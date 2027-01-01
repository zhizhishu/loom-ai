// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import type { AgentProfile, ConversationItem, ThreadSnapshot } from './types'
import { QuickAsk, type QuickAskProps } from './QuickAsk'
import { writeQuickAskDraft, type QuickAskDrafts } from './quick-ask'
import { LoomApp } from './LoomApp'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const serviceMock = vi.hoisted(() => ({ createThreadForAgent: vi.fn(), readThreadSnapshot: vi.fn() }))
type ConversationProps = Parameters<typeof import('./ConversationView').ConversationView>[0]
type SidebarProps = Parameters<typeof import('./Sidebar').Sidebar>[0]
const conversationMock = vi.hoisted(() => ({ props: null as ConversationProps | null, sidebar: null as SidebarProps | null }))
const captureMock = vi.hoisted(() => ({ props: null as null | { file: File | null; disabled?: boolean; scope?: unknown; onFile(file: File | null): void } }))
vi.mock('./service', async importOriginal => {
  const actual = await importOriginal<typeof import('./service')>()
  return { ...actual, createThreadForAgent: serviceMock.createThreadForAgent, readThreadSnapshot: serviceMock.readThreadSnapshot }
})
vi.mock('./Avatar', () => ({ Avatar: () => null, LoomMark: () => null }))
vi.mock('./pi-questions', () => ({ usePiQuestions: () => ({ questions: [], error: null, answer: vi.fn() }) }))
vi.mock('./QuickCapture', () => ({
  QuickCapture: (props: { file: File | null; disabled?: boolean; scope?: unknown; onFile(file: File | null): void }) => {
    captureMock.props = props
    const [review, setReview] = useState<'current' | 'previous' | null>(null)
    if (!props.file || props.disabled) return null
    return <div data-testid="quick-capture" onKeyDown={event => {
      // The real child handles Escape on bubble, after Radix's document capture listener.
      if (review && event.key === 'Escape' && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) setReview(null)
    }}>
      <button type="button" data-testid="quick-capture-open-review" aria-pressed={review === 'current'} onClick={() => setReview('current')}/>
      <button type="button" data-testid="quick-capture-open-previous" aria-pressed={review === 'previous'} onClick={() => setReview('previous')}/>
      {review && <section data-testid="quick-capture-review-dialog">
        <button type="button" autoFocus data-testid="quick-capture-review-close" onClick={() => setReview(null)}/>
      </section>}
    </div>
  }
}))
vi.mock('./BotBoard', () => ({ BotBoard: () => null }))
vi.mock('./PendingInbox', () => ({ PendingInbox: () => null }))
vi.mock('./Sidebar', () => ({ Sidebar: (props: SidebarProps) => {
  conversationMock.sidebar = props
  return props.navigation ? <>
    <button type="button" data-testid="sidebar-search-trigger" ref={props.navigation.searchRef} onClick={props.navigation.onSearch}/>
    <button type="button" data-testid="quick-ask-trigger" disabled={props.navigation.quickAskUnavailable} onClick={e => props.navigation!.onQuickAsk(e.currentTarget)}/>
  </> : null
} }))
vi.mock('./ConversationView', () => ({
  ConversationView: (props: ConversationProps) => { conversationMock.props = props; return null }
}))
vi.mock('./SettingsPage', async () => ({ SettingsPage: (await import('./SettingsPersonal')).ShortcutsSection }))
vi.mock('../ShortcutSettings', () => ({ ShortcutSettings: () => null }))
vi.mock('./Inspector', () => ({ Inspector: () => null, attentionFactsFromWork: () => [], flattenWork: () => [] }))
vi.mock('./ProfileMenu', () => ({ ProfileMenu: () => null }))
vi.mock('./RunStatusDialog', () => ({ RunStatusDialog: () => null }))
vi.mock('./SetupChecklist', () => ({ SetupChecklist: () => null }))

const agents = [
  { agentId: 'a1', displayName: 'Alpha', teamRole: 'Builder', professionalResponsibilities: 'Build things', presence: 'present', removedAt: null, isBuiltinPiPrimary: false, memberOrder: 1 },
  { agentId: 'a2', displayName: 'Beta', teamRole: 'Reviewer', professionalResponsibilities: 'Audit security', presence: 'present', removedAt: null, isBuiltinPiPrimary: false, memberOrder: 2 },
  { agentId: 'a3', displayName: 'Gamma', teamRole: 'Writer', professionalResponsibilities: 'Write docs', presence: 'removed', removedAt: null, isBuiltinPiPrimary: false, memberOrder: 3 }
] as unknown as AgentProfile[]

const currentThread: ConversationItem = {
  id: 'thread-1', threadId: 'thread-1', title: 'Current', subtitle: '', agentId: 'a1', missionId: null, updatedAt: null, unread: false
}
const singleSnapshot = {
  thread: { id: 'thread-1', defaultLeadAgentId: 'a1' },
  members: [{ agentId: 'a1', membershipStatus: 'active' }],
  messages: [], agentRuns: [], approvals: []
} as unknown as ThreadSnapshot

const shellData = {
  firstRunThreadId: null,
  agents,
  conversations: [currentThread],
  hidden: [],
  missions: [],
  bundles: [],
  snapshot: null as ThreadSnapshot | null,
  loading: false,
  error: null,
  selectedId: 'thread-1',
  openConversation: vi.fn(async () => {}),
  refresh: vi.fn(async () => {}),
  send: vi.fn(),
  createConversation: vi.fn(),
  select: vi.fn(async () => {}),
  setHidden: vi.fn(),
  reorderConversations: vi.fn(),
  renameThread: vi.fn(),
  deleteThread: vi.fn()
}

vi.mock('./useLoomData', () => ({ useLoomData: () => shellData }))

let host: HTMLDivElement, root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  serviceMock.createThreadForAgent.mockReset()
  serviceMock.readThreadSnapshot.mockReset()
  conversationMock.props = null
  conversationMock.sidebar = null
  captureMock.props = null
  shellData.conversations = [currentThread]
  shellData.selectedId = currentThread.id
  shellData.setHidden.mockReset()
  shellData.deleteThread.mockReset()
  shellData.snapshot = null
  shellData.openConversation.mockReset()
  shellData.openConversation.mockImplementation(async () => {})
  shellData.refresh.mockReset()
  shellData.refresh.mockImplementation(async () => {})
  shellData.send.mockReset()
  sessionStorage.clear()
  localStorage.clear()
  delete (window as unknown as { loom?: unknown }).loom
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  document.body.innerHTML = ''
})

async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function press(target: EventTarget, key: string, init: KeyboardEventInit & { isComposing?: boolean; keyCode?: number } = {}) {
  const { isComposing, keyCode, ...rest } = init
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...rest })
  if (isComposing !== undefined) Object.defineProperty(event, 'isComposing', { value: isComposing })
  if (keyCode !== undefined) Object.defineProperty(event, 'keyCode', { value: keyCode })
  await act(async () => { target.dispatchEvent(event) })
  return event
}

function Harness(props: {
  onSubmit?: QuickAskProps['onSubmit']
  onClose?: () => void
  busy?: boolean
  error?: string | null
  returnFocus?: HTMLElement | null
  initialAgentId?: string
  agents?: readonly AgentProfile[]
}) {
  const [open, setOpen] = useState(true)
  const [drafts, setDrafts] = useState<QuickAskDrafts>({})
  return <QuickAsk open={open} theme="day" agents={props.agents ?? agents} initialAgentId={props.initialAgentId ?? 'a1'}
    drafts={drafts} onDraft={(agentId, text) => setDrafts(current => writeQuickAskDraft(current, agentId, text))}
    onClose={() => { props.onClose?.(); setOpen(false) }}
    onSubmit={props.onSubmit ?? (() => {})} busy={props.busy} error={props.error} returnFocus={props.returnFocus}/>
}

const dialog = () => document.querySelector<HTMLElement>('[data-testid="quick-ask-dialog"]')
const textarea = () => document.querySelector<HTMLTextAreaElement>('[data-testid="quick-ask-dialog"] textarea')!
const selector = () => document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-agent-select"]')!
const sendNow = () => document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-send-now"]')!
async function openQuickSettings() {
  const trigger = dialog()!.querySelector<HTMLButtonElement>('[data-testid="quick-ask-settings"]')!
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  await act(async () => { trigger.click() })
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
}

describe('QuickAsk', () => {
  it('focuses the question input, isolates drafts per assistant, and leaves Shift+Tab as a normal exit', async () => {
    await act(async () => { root.render(<Harness/>) })
    expect(dialog()?.querySelector('h2')?.textContent).toBe('快问')
    expect(selector().textContent).toContain('Alpha')
    expect(selector().textContent).not.toContain('Gamma')
    expect(document.activeElement).toBe(textarea())

    await type(textarea(), 'question for Alpha')
    const tab = await press(textarea(), 'Tab')
    expect(tab.defaultPrevented).toBe(true)
    expect(selector().textContent).toContain('Beta')
    expect(textarea().value).toBe('')

    await type(textarea(), 'question for Beta')
    await press(textarea(), 'Tab')
    expect(selector().textContent).toContain('Alpha')
    expect(textarea().value).toBe('question for Alpha')

    const shiftTab = await press(textarea(), 'Tab', { shiftKey: true })
    expect(shiftTab.defaultPrevented).toBe(false)
    expect(selector().textContent).toContain('Alpha')
    const buttonTab = await press(selector(), 'Tab')
    expect(buttonTab.defaultPrevented).toBe(false)

    await act(async () => { root.render(<Harness agents={[agents[0]]}/>) })
    const singleTab = await press(textarea(), 'Tab')
    expect(singleTab.defaultPrevented).toBe(false)
  })

  it('switches by keyboard in the picker without sending the question', async () => {
    const onSubmit = vi.fn()
    await act(async () => { root.render(<Harness onSubmit={onSubmit}/>) })
    await act(async () => { selector().click() })
    const search = dialog()!.querySelector<HTMLInputElement>('[role="combobox"]')!
    await press(search, 'ArrowDown')
    await press(search, 'Enter')
    expect(selector().textContent).toContain('Beta')
    expect(onSubmit).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(textarea())
  })

  it('lists assistants, selects one, closes the picker before the dialog, and restores focus', async () => {
    const opener = document.createElement('button')
    opener.textContent = 'opener'
    document.body.append(opener)
    opener.focus()
    const onClose = vi.fn()
    await act(async () => { root.render(<Harness onClose={onClose} returnFocus={opener}/>) })

    await act(async () => { selector().click() })
    const options = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    expect(options).toHaveLength(2)
    const beta = options.find(row => row.textContent?.includes('Beta'))!
    await act(async () => { beta.click() })
    expect(document.querySelector('[data-testid="quick-ask-picker"]')).toBeNull()
    expect(selector().textContent).toContain('Beta')
    expect(document.activeElement).toBe(textarea())

    await act(async () => { selector().click() })
    const composingEscape = await press(selector(), 'Escape', { isComposing: true, keyCode: 229 })
    expect(composingEscape.defaultPrevented).toBe(true)
    expect(document.querySelector('[data-testid="quick-ask-picker"]')).not.toBeNull()
    expect(dialog()).not.toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    const pickerEscape = await press(selector(), 'Escape')
    expect(pickerEscape.defaultPrevented).toBe(true)
    expect(document.querySelector('[data-testid="quick-ask-picker"]')).toBeNull()
    expect(dialog()).not.toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(selector())

    await press(document, 'Escape')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(dialog()).toBeNull()
    expect(document.activeElement).toBe(opener)
  })

  it('closes the capture review and refocuses its opener before Escape dismisses the picker and QuickAsk', async () => {
    const onClose = vi.fn()
    const file = new File(['a'], 'keep.png', { type: 'image/png' })
    await act(async () => { root.render(<Harness onClose={onClose}/>) })
    await act(async () => { captureMock.props!.onFile(file) })
    const ask = dialog()!
    const previous = ask.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-previous"]')!
    await act(async () => { selector().click(); previous.click() })
    const close = ask.querySelector<HTMLButtonElement>('[data-testid="quick-capture-review-close"]')!
    expect(document.activeElement).toBe(close)

    await press(close, 'Escape', { isComposing: true })
    await press(close, 'Escape', { repeat: true })
    const consumed = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    consumed.preventDefault()
    await act(async () => { close.dispatchEvent(consumed) })
    expect(document.activeElement).toBe(close)

    expect((await press(close, 'Escape')).defaultPrevented).toBe(true)
    expect(ask.querySelector('[data-testid="quick-capture-review-dialog"]')).toBeNull()
    expect(document.activeElement).toBe(previous)
    expect(captureMock.props?.file).toBe(file)
    expect(selector().getAttribute('aria-expanded')).toBe('true')
    await press(previous, 'Escape')
    expect(selector().getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(selector())

    const current = ask.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-review"]')!
    await act(async () => { current.click() })
    await press(document, 'Escape')
    expect(ask.querySelector('[data-testid="quick-capture-review-dialog"]')).toBeNull()
    expect(document.activeElement).toBe(current)
    expect(onClose).not.toHaveBeenCalled()
    await press(current, 'Escape')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps IME composition from switching, submitting or dismissing, and submits the exact text with Ctrl+Enter', async () => {
    const onSubmit = vi.fn()
    const onClose = vi.fn()
    await act(async () => { root.render(<Harness onSubmit={onSubmit} onClose={onClose}/>) })

    await type(textarea(), '  ask exactly  ')
    const tab = await press(textarea(), 'Tab', { isComposing: true, keyCode: 229 })
    expect(tab.defaultPrevented).toBe(false)
    expect(selector().textContent).toContain('Alpha')
    const ctrlEnter = await press(textarea(), 'Enter', { ctrlKey: true, isComposing: true, keyCode: 229 })
    expect(ctrlEnter.defaultPrevented).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()
    await press(textarea(), 'Escape', { isComposing: true, keyCode: 229 })
    expect(onClose).not.toHaveBeenCalled()
    expect(dialog()).not.toBeNull()

    await press(textarea(), 'Enter', { ctrlKey: true })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ agentId: 'a1', text: '  ask exactly  ' })
    onSubmit.mockClear()
    expect((await press(textarea(), 'Enter', { shiftKey: true })).defaultPrevented).toBe(false)
    await press(textarea(), 'Enter', { isComposing: true })
    await press(textarea(), 'Enter', { keyCode: 229 })
    await press(textarea(), 'Enter', { repeat: true })
    expect(onSubmit).not.toHaveBeenCalled()
    expect((await press(textarea(), 'Enter')).defaultPrevented).toBe(true)
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ agentId: 'a1', text: '  ask exactly  ', sendNow: true })
  })

  it('keeps IME composition truth across keys lacking native flags, and a lone 229 does not stick', async () => {
    const onClose = vi.fn()
    const onSubmit = vi.fn()
    await act(async () => { root.render(<Harness onClose={onClose} onSubmit={onSubmit}/>) })
    const input = textarea()
    await type(input, 'composing question')
    await act(async () => { input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })) })
    await act(async () => { sendNow().click() })
    expect(onSubmit).not.toHaveBeenCalled()

    const tabDuring = await press(input, 'Tab')
    expect(tabDuring.defaultPrevented).toBe(false)
    expect(selector().textContent).toContain('Alpha')
    const enterDuring = await press(input, 'Enter', { ctrlKey: true })
    expect(enterDuring.defaultPrevented).toBe(false)
    expect(onSubmit).not.toHaveBeenCalled()
    await press(input, 'Escape')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(onClose).not.toHaveBeenCalled()
    expect(dialog()).not.toBeNull()

    await act(async () => { input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })) })
    const lone229 = await press(input, 'Tab', { keyCode: 229 })
    expect(lone229.defaultPrevented).toBe(false)
    expect(selector().textContent).toContain('Alpha')
    const afterLone = await press(input, 'Tab')
    expect(afterLone.defaultPrevented).toBe(true)
    expect(selector().textContent).toContain('Beta')

    await type(input, 'draft')
    await press(input, 'Enter', { ctrlKey: true })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ agentId: 'a2', text: 'draft' })
    await press(input, 'Escape')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps the confirmed file when reselecting the current assistant and clears it on a real switch', async () => {
    const file = new File(['a'], 'keep.png', { type: 'image/png' })
    const onSubmit = vi.fn()
    await act(async () => { root.render(<Harness onSubmit={onSubmit}/>) })
    await act(async () => { captureMock.props!.onFile(file) })
    expect(captureMock.props?.file).toBe(file)
    await act(async () => { selector().click() })
    const alpha = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(row => row.textContent?.includes('Alpha'))!
    await act(async () => { alpha.click() })
    expect(selector().textContent).toContain('Alpha')
    expect(captureMock.props?.file).toBe(file)
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-submit"]')!.click() })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ agentId: 'a1', text: '', files: [file] })
    await act(async () => { selector().click() })
    const beta = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(row => row.textContent?.includes('Beta'))!
    await act(async () => { beta.click() })
    expect(selector().textContent).toContain('Beta')
    expect(captureMock.props?.file).toBeNull()
  })

  it('keeps the confirmed file when only the parent suggestion changes, then submits that original file', async () => {
    const file = new File(['a'], 'keep-original.png', { type: 'image/png' })
    const onSubmit = vi.fn()
    await act(async () => { root.render(<Harness onSubmit={onSubmit}/>) })
    await act(async () => { selector().click() })
    const beta = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(row => row.textContent?.includes('Beta'))!
    await act(async () => { beta.click() })
    expect(selector().textContent).toContain('Beta')
    await act(async () => { captureMock.props!.onFile(file) })
    expect(captureMock.props?.file).toBe(file)
    await act(async () => { root.render(<Harness onSubmit={onSubmit} initialAgentId="a2"/>) })
    expect(selector().textContent).toContain('Beta')
    expect(captureMock.props?.file).toBe(file)
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-submit"]')!.click() })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ agentId: 'a2', text: '', files: [file] })
    expect(onSubmit.mock.calls[0][0].files?.[0]).toBe(file)
  })

  it('only submits a confirmed capture to the selected assistant and clears it on switch, connection change and close', async () => {
    const onSubmit = vi.fn()
    const fileA = new File(['a'], 'alpha.png', { type: 'image/png' })
    const fileB = new File(['b'], 'beta.png', { type: 'image/png' })
    function CaptureHarness() {
      const [open, setOpen] = useState(true)
      const [drafts, setDrafts] = useState<QuickAskDrafts>({})
      const [connection, setConnection] = useState('account-a')
      return <>
        <button type="button" data-testid="capture-switch-connection" onClick={() => setConnection('account-b')}>switch connection</button>
        <button type="button" data-testid="capture-reopen" onClick={() => setOpen(true)}>reopen</button>
        <QuickAsk open={open} theme="day" agents={agents} initialAgentId="a1" connection={connection}
          drafts={drafts} onDraft={(agentId, text) => setDrafts(current => writeQuickAskDraft(current, agentId, text))}
          onClose={() => setOpen(false)} onSubmit={onSubmit}/>
      </>
    }
    await act(async () => { root.render(<CaptureHarness/>) })
    const submit = () => document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-submit"]')!
    expect(captureMock.props?.file).toBeNull()
    expect(captureMock.props?.disabled).toBe(false)
    expect(submit().disabled).toBe(true)

    await act(async () => { captureMock.props!.onFile(fileA) })
    expect(captureMock.props?.file).toBe(fileA)
    expect(submit().disabled).toBe(false)
    expect(localStorage.length).toBe(0)

    await press(textarea(), 'Tab')
    expect(captureMock.props?.file).toBeNull()
    expect(submit().disabled).toBe(true)
    await press(textarea(), 'Tab')
    expect(captureMock.props?.file).toBeNull()

    await act(async () => { captureMock.props!.onFile(fileA) })
    expect(captureMock.props?.file).toBe(fileA)
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="capture-switch-connection"]')!.click() })
    expect(captureMock.props?.file).toBeNull()

    await act(async () => { captureMock.props!.onFile(fileA) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-close"]')!.click() })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="capture-reopen"]')!.click() })
    expect(captureMock.props?.file).toBeNull()

    await act(async () => { captureMock.props!.onFile(fileB) })
    await type(textarea(), 'ask with image')
    await act(async () => { submit().click() })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ agentId: 'a1', text: 'ask with image', files: [fileB] })
    expect(localStorage.length).toBe(0)

    await press(textarea(), 'Tab')
    expect(captureMock.props?.file).toBeNull()
    await press(textarea(), 'Tab')
    await act(async () => { captureMock.props!.onFile(fileA) })
    await act(async () => { submit().click() })
    expect(onSubmit).toHaveBeenLastCalledWith({ agentId: 'a1', text: 'ask with image', files: [fileA] })
  })

  it('appends pasted images to picked files, allows removal and never transfers files on Tab', async () => {
    const onSubmit = vi.fn()
    await act(async () => { root.render(<Harness onSubmit={onSubmit}/>) })
    const picker = dialog()!.querySelector<HTMLInputElement>('[data-testid="quick-ask-file-input"]')!
    const note = new File(['note'], 'note.txt', { type: 'text/plain' })
    const image = new File(['image'], 'paste.png', { type: 'image/png' })
    Object.defineProperty(picker, 'files', { configurable: true, writable: true, value: [note] })
    await act(async () => { picker.dispatchEvent(new Event('change', { bubbles: true })) })
    const paste = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(paste, 'clipboardData', { value: { files: [image] } })
    await act(async () => { textarea().dispatchEvent(paste) })
    expect(paste.defaultPrevented).toBe(true)
    expect(dialog()?.querySelectorAll('.ln-pending-attachment')).toHaveLength(2)
    await act(async () => { dialog()!.querySelector<HTMLButtonElement>('.ln-pending-attachment button')!.click() })
    await press(textarea(), 'Enter', { metaKey: true })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ agentId: 'a1', text: '', files: [image] })
    await press(textarea(), 'Tab')
    expect(dialog()?.querySelector('.ln-pending-attachment')).toBeNull()
    expect(sendNow().disabled).toBe(true)
  })

  it('disables handoff for blank text or busy state and announces errors', async () => {
    const onSubmit = vi.fn()
    await act(async () => { root.render(<Harness onSubmit={onSubmit} error="creation failed"/>) })
    const submit = () => document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-submit"]')!
    expect(submit().disabled).toBe(true)
    expect(sendNow().disabled).toBe(true)
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('creation failed')

    await type(textarea(), 'hello')
    expect(submit().disabled).toBe(false)
    expect(submit().textContent).toContain('带到新对话')
    expect(submit().textContent).toContain('Alpha')
    expect(sendNow().getAttribute('aria-label')).toBe('立即发送')
    expect(textarea().hasAttribute('data-dialog-initial-focus')).toBe(true)
    expect(sendNow().disabled).toBe(false)
    await act(async () => { submit().click() })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ agentId: 'a1', text: 'hello' })
    onSubmit.mockClear()
    await act(async () => { sendNow().click(); sendNow().click(); submit().click() })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ agentId: 'a1', text: 'hello', sendNow: true })

    await act(async () => { root.render(<Harness onSubmit={onSubmit} busy/>) })
    expect(submit().disabled).toBe(true)
    expect(submit().textContent).toBe('正在新建…')
    expect(sendNow().disabled).toBe(true)
    expect(textarea().disabled).toBe(true)
    expect(selector().disabled).toBe(true)
    expect(captureMock.props?.disabled).toBe(true)
  })
})

describe('LoomApp quick ask wiring', () => {
  it('hides a thread directly, but still requires confirmation and the correct version to delete', async () => {
    const client = { request: vi.fn(async () => { throw new Error('unused') }) }
    serviceMock.readThreadSnapshot.mockResolvedValue({ thread: { ...currentThread, version: 9 } })
    await act(async () => { root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>) })
    await act(async () => { conversationMock.sidebar!.onHideConversation!(currentThread) })
    expect(shellData.setHidden).toHaveBeenCalledExactlyOnceWith(currentThread.id, true)
    expect(serviceMock.readThreadSnapshot).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    await act(async () => { conversationMock.sidebar!.onDeleteConversation!(currentThread) })
    const confirm = document.querySelector('[role="alertdialog"]')!
    expect(confirm.textContent).toContain('删除对话？')
    expect(shellData.deleteThread).not.toHaveBeenCalled()
    await act(async () => { confirm.querySelector<HTMLButtonElement>('.is-danger')!.click() })
    expect(shellData.deleteThread).toHaveBeenCalledExactlyOnceWith(currentThread.id, 9)
  })

  it('sends once to the selected assistant’s new thread before navigation renders, preserving the original composer', async () => {
    const original = new File(['original'], 'old.txt')
    const image = new File(['png'], 'new.png', { type: 'image/png' })
    const client = { request: vi.fn(async () => { throw new Error('unused') }) }
    serviceMock.createThreadForAgent.mockResolvedValue('thread-now')
    shellData.send.mockResolvedValue({ threadId: 'thread-now', threadMessageId: 'message-now' })
    await act(async () => { root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>) })
    await act(async () => {
      conversationMock.props!.onDraft('original draft')
      conversationMock.props!.onFiles([original])
      document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click()
    })
    await press(textarea(), 'Tab')
    await type(textarea(), '  ask Beta  ')
    await act(async () => { captureMock.props!.onFile(image) })
    expect(captureMock.props?.file).toBe(image)
    const button = sendNow()
    await act(async () => { button.click(); button.click() })
    expect(serviceMock.createThreadForAgent).toHaveBeenCalledExactlyOnceWith(client, 'a2')
    expect(shellData.openConversation).toHaveBeenCalledExactlyOnceWith('thread-now')
    expect(shellData.send).toHaveBeenCalledExactlyOnceWith('  ask Beta  ', [image], undefined, expect.any(Function),
      expect.objectContaining({ itemId: 'thread-now', threadId: 'thread-now', agentId: 'a2', freshDraft: true, distinctAttempt: true }))
    expect(dialog()).toBeNull()
    expect(conversationMock.props!.draft).toBe('original draft')
    expect(conversationMock.props!.files[0]).toBe(original)
    expect(sessionStorage.getItem('loom.native.compose:thread-1')).toBe('original draft')
    expect(sessionStorage.getItem('loom.native.compose:thread-now')).toBe('')
  })

  it('parks a failed immediate send with its exact text and capture for retry in the new thread only', async () => {
    const client = { request: vi.fn(async () => { throw new Error('unused') }) }
    const environment = { client } as unknown as BusinessEnvironment
    const image = new File(['png'], 'keep.png', { type: 'image/png' })
    serviceMock.createThreadForAgent.mockResolvedValue('thread-retry')
    shellData.send.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ threadId: 'thread-retry', threadMessageId: 'sent' })
    await act(async () => { root.render(<LoomApp environment={environment}/>) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    await type(textarea(), 'keep my question')
    await act(async () => { captureMock.props!.onFile(image) })
    await act(async () => { sendNow().click() })
    expect(dialog()).toBeNull()
    expect(shellData.send).toHaveBeenCalledTimes(1)
    expect(conversationMock.props!.errorRecovery).toBeNull()
    shellData.selectedId = 'thread-retry'
    shellData.conversations = [...shellData.conversations, { ...currentThread, id: 'thread-retry', threadId: 'thread-retry' }]
    await act(async () => { root.render(<LoomApp environment={environment}/>) })
    expect(conversationMock.props!.errorRecovery?.text).toBe('keep my question')
    expect(conversationMock.props!.errorRecovery?.files[0]).toBe(image)
    await act(async () => { conversationMock.props!.onRetryFailed!() })
    expect(shellData.send).toHaveBeenCalledTimes(2)
    expect(shellData.send).toHaveBeenLastCalledWith('keep my question', [image], undefined, expect.any(Function),
      expect.objectContaining({ threadId: 'thread-retry', distinctAttempt: false }))
    expect(serviceMock.createThreadForAgent).toHaveBeenCalledTimes(1)
    expect(conversationMock.props!.errorRecovery).toBeNull()
  })

  it('hands a confirmed capture through the real composer draft and never sends it', async () => {
    const image = new File(['png'], 'picked.png', { type: 'image/png' })
    serviceMock.createThreadForAgent.mockResolvedValue('thread-image')
    const client = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    await act(async () => {
      root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>)
    })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    expect(captureMock.props?.file).toBeNull()
    await act(async () => { captureMock.props!.onFile(image) })
    expect(captureMock.props?.file).toBe(image)
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-submit"]')!.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(serviceMock.createThreadForAgent).toHaveBeenCalledExactlyOnceWith(client, 'a1')
    expect(shellData.openConversation).toHaveBeenCalledExactlyOnceWith('thread-image')
    expect(shellData.send).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('loom.native.compose:thread-image') ?? '').toBe('')
    expect(localStorage.length).toBe(0)
  })

  it('opens from the rail entry shortcut and hands off once into a new thread draft without sending', async () => {
    const client = {
      request: vi.fn(async (method: string) => {
        if (method === 'mcp.config.get') return { servers: [], configDigest: '0' }
        throw new Error('unused')
      })
    }
    serviceMock.createThreadForAgent.mockResolvedValue('thread-new')
    await act(async () => {
      root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>)
    })
    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!
    expect(trigger).not.toBeNull()
    expect(trigger.disabled).toBe(false)
    trigger.focus()

    const mac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform)
    const shortcut = new KeyboardEvent('keydown', { key: 'k', shiftKey: true, [mac ? 'metaKey' : 'ctrlKey']: true, bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(shortcut) })
    expect(shortcut.defaultPrevented).toBe(true)
    expect(dialog()).not.toBeNull()

    await type(textarea(), 'quick handoff')
    const submit = document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-submit"]')!
    await act(async () => { submit.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })

    expect(serviceMock.createThreadForAgent).toHaveBeenCalledTimes(1)
    expect(serviceMock.createThreadForAgent).toHaveBeenCalledWith(client, 'a1')
    expect(shellData.openConversation).toHaveBeenCalledExactlyOnceWith('thread-new')
    expect(sessionStorage.getItem('loom.native.compose:thread-new')).toBe('quick handoff')
    expect(sessionStorage.getItem('loom.native.compose:thread-1')).toBeNull()
    expect(shellData.send).not.toHaveBeenCalled()
    expect(dialog()).toBeNull()
  })

  it('hands a matching single-assistant thread draft to a new thread without clearing the independent QuickAsk draft', async () => {
    shellData.snapshot = singleSnapshot
    sessionStorage.setItem('loom.native.compose:thread-1', 'original draft')
    serviceMock.createThreadForAgent.mockResolvedValue('thread-new-task')
    const client = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    await act(async () => {
      root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>)
    })
    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!
    await act(async () => { trigger.click() })
    await type(textarea(), '另起一个任务：查天气')
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-close"]')!.click() })
    expect(dialog()).toBeNull()

    await act(async () => { conversationMock.props!.onStartNewTask?.('另起一个任务：查天气') })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(serviceMock.createThreadForAgent).toHaveBeenCalledTimes(1)
    expect(serviceMock.createThreadForAgent).toHaveBeenCalledWith(client, 'a1')
    expect(shellData.openConversation).toHaveBeenCalledExactlyOnceWith('thread-new-task')
    expect(sessionStorage.getItem('loom.native.compose:thread-new-task')).toBe('另起一个任务：查天气')
    expect(sessionStorage.getItem('loom.native.compose:thread-1')).toBe('original draft')
    expect(shellData.send).not.toHaveBeenCalled()

    await act(async () => { trigger.click() })
    expect(textarea().value).toBe('另起一个任务：查天气')
  })

  it('refuses a group thread or mismatched snapshot for onStartNewTask', async () => {
    shellData.snapshot = {
      ...singleSnapshot,
      members: [{ agentId: 'a1', membershipStatus: 'active' }, { agentId: 'a2', membershipStatus: 'active' }]
    } as unknown as ThreadSnapshot
    const client = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    await act(async () => {
      root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>)
    })
    expect(conversationMock.props!.onStartNewTask).toBeDefined()
    await act(async () => { conversationMock.props!.onStartNewTask?.('另起一个任务：查天气') })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(serviceMock.createThreadForAgent).not.toHaveBeenCalled()
    expect(shellData.openConversation).not.toHaveBeenCalled()
  })

  it('shows hidden-dialog errors in the visible notice when onStartNewTask creation fails', async () => {
    shellData.snapshot = singleSnapshot
    serviceMock.createThreadForAgent.mockRejectedValue(new Error('raw secret create failure'))
    const client = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    await act(async () => {
      root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>)
    })
    expect(dialog()).toBeNull()
    await act(async () => { conversationMock.props!.onStartNewTask?.('另起一个任务：查天气') })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(shellData.openConversation).not.toHaveBeenCalled()
    expect(shellData.send).not.toHaveBeenCalled()
    const notice = document.querySelector('[role="alert"]')?.textContent ?? ''
    expect(notice).toContain('会话创建结果暂时不可用，请重试。')
    expect(notice).not.toContain('raw secret')
  })

  it('keeps the created thread draft and shows a fixed notice when opening fails', async () => {
    serviceMock.createThreadForAgent.mockResolvedValue('thread-keep')
    shellData.openConversation.mockRejectedValueOnce(new Error('raw secret open failure'))
    const client = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    await act(async () => {
      root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>)
    })
    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!
    await act(async () => { trigger.click() })
    await type(textarea(), 'keep this draft')
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-submit"]')!.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(sessionStorage.getItem('loom.native.compose:thread-keep')).toBe('keep this draft')
    expect(serviceMock.createThreadForAgent).toHaveBeenCalledTimes(1)
    expect(shellData.send).not.toHaveBeenCalled()
    expect(document.querySelector('[data-testid="quick-ask-dialog"]')).toBeNull()
    const notice = document.querySelector('[role="alert"]')?.textContent ?? ''
    expect(notice).toContain('会话已创建，但暂时无法打开。请刷新会话列表后重试。')
    expect(notice).not.toContain('raw secret')
  })

  it('preserves a confirmed capture in the recoverable thread draft when opening fails', async () => {
    const image = new File(['png'], 'keep.png', { type: 'image/png' })
    serviceMock.createThreadForAgent.mockResolvedValue('thread-keep-image')
    shellData.openConversation.mockRejectedValueOnce(new Error('raw secret open failure'))
    const client = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    await act(async () => {
      root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>)
    })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    await act(async () => { captureMock.props!.onFile(image) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-submit"]')!.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(serviceMock.createThreadForAgent).toHaveBeenCalledTimes(1)
    expect(shellData.send).not.toHaveBeenCalled()
    expect(document.querySelector('[data-testid="quick-ask-dialog"]')).toBeNull()
    expect(localStorage.length).toBe(0)
    const notice = document.querySelector('[role="alert"]')?.textContent ?? ''
    expect(notice).toContain('会话已创建，但暂时无法打开。请刷新会话列表后重试。')
    expect(notice).not.toContain('raw secret')
  })

  it('keeps Ctrl+K search and quick-ask shortcuts conflict-free', async () => {
    const client = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    await act(async () => { root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>) })
    const plainK = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(plainK) })
    expect(plainK.defaultPrevented).toBe(true)
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    expect(dialog()).toBeNull()
    await press(document, 'Escape')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    const mac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform)
    const quick = new KeyboardEvent('keydown', { key: 'k', shiftKey: true, [mac ? 'metaKey' : 'ctrlKey']: true, bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(quick) })
    expect(quick.defaultPrevented).toBe(true)
    expect(dialog()).not.toBeNull()
  })

  it('does not open over another dialog while leaving the existing search shortcut intact', async () => {
    const client = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    await act(async () => {
      root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>)
    })
    const search = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(search) })
    expect(search.defaultPrevented).toBe(true)
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="quick-ask-dialog"]')).toBeNull()
    expect(document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.disabled).toBe(true)

    const mac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform)
    const quick = new KeyboardEvent('keydown', { key: 'k', shiftKey: true, [mac ? 'metaKey' : 'ctrlKey']: true, bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(quick) })
    expect(quick.defaultPrevented).toBe(false)
    expect(document.querySelector('[data-testid="quick-ask-dialog"]')).toBeNull()
  })

  it('captures connection A -> B -> A by scope and never revives an unconfirmed or confirmed old file', async () => {
    const fileA1 = new File(['a'], 'first-a.png', { type: 'image/png' })
    const fileA2 = new File(['a2'], 'second-a.png', { type: 'image/png' })
    const fileB = new File(['b'], 'b.png', { type: 'image/png' })
    const onSubmit = vi.fn()
    const connectionA = { id: 'same-a' }
    const connectionB = { id: 'b' }
    function ScopeHarness() {
      const [open, setOpen] = useState(true)
      const [drafts, setDrafts] = useState<QuickAskDrafts>({})
      const [connection, setConnection] = useState<unknown>(connectionA)
      return <>
        <button type="button" data-testid="scope-a" onClick={() => setConnection(connectionA)}>a</button>
        <button type="button" data-testid="scope-b" onClick={() => setConnection(connectionB)}>b</button>
        <QuickAsk open={open} agents={agents} initialAgentId="a1" connection={connection}
          drafts={drafts} onDraft={(agentId, text) => setDrafts(current => writeQuickAskDraft(current, agentId, text))}
          onClose={() => setOpen(false)} onSubmit={onSubmit}/>
      </>
    }
    await act(async () => { root.render(<ScopeHarness/>) })
    const switchScope = async (id: 'scope-a' | 'scope-b') => { await act(async () => { document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click() }) }
    expect(captureMock.props?.scope).toBe(connectionA)
    await act(async () => { captureMock.props!.onFile(fileA1) })
    expect(captureMock.props?.file).toBe(fileA1)

    // Unconfirmed A then B: B cannot inherit A's file, and switching back to A cannot revive it.
    await switchScope('scope-b')
    expect(captureMock.props?.scope).toBe(connectionB)
    expect(captureMock.props?.file).toBeNull()
    await switchScope('scope-a')
    expect(captureMock.props?.scope).toBe(connectionA)
    expect(captureMock.props?.file).toBeNull()

    // A delayed clear from the old A scope must not erase a newer file or cross into B.
    await act(async () => { captureMock.props!.onFile(fileA2) })
    expect(captureMock.props?.file).toBe(fileA2)
    await switchScope('scope-b')
    expect(captureMock.props?.file).toBeNull()
    await act(async () => { captureMock.props!.onFile(fileB) })
    expect(captureMock.props?.file).toBe(fileB)
    await switchScope('scope-a')
    expect(captureMock.props?.file).toBeNull()
    await act(async () => { captureMock.props!.onFile(fileA2) })
    await type(textarea(), 'only current A')
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-submit"]')!.click() })
    expect(onSubmit).toHaveBeenCalledExactlyOnceWith({ agentId: 'a1', text: 'only current A', files: [fileA2] })
  })

  it('retires drafts, captures and pending handoffs on a client switch, including A → B → A', async () => {
    const makeClient = () => ({ request: vi.fn(async (method: string) => method === 'mcp.config.get'
      ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) })
    const a = makeClient(), b = makeClient()
    const show = async (client: typeof a) => {
      await act(async () => { root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>) })
      expect(dialog()).toBeNull()
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
      expect(textarea().value).toBe('')
      expect(textarea().disabled).toBe(false)
      expect(captureMock.props?.file).toBeNull()
    }
    let finish!: (id: string) => void
    serviceMock.createThreadForAgent.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve }))
    await show(a)
    await type(textarea(), 'first client')
    await act(async () => { captureMock.props!.onFile(new File(['a'], 'a.png', { type: 'image/png' })) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-submit"]')!.click() })
    expect(textarea().disabled).toBe(true)
    await show(b)
    await type(textarea(), 'second client')
    await show(a)
    await type(textarea(), 'new draft')
    await act(async () => { finish('retired-thread') })
    expect(textarea().value).toBe('new draft')
    expect(shellData.openConversation).not.toHaveBeenCalled()
    expect(shellData.send).not.toHaveBeenCalled()
  })

  it('shares preference switches with desktop wake and refreshes the actual bridge values on open', async () => {
    let wake!: () => void
    let enabled = false, floating = false, conflict = true
    const accelerator = 'CommandOrControl+Alt+Shift+J'
    const shortcut = {
      get: vi.fn(async () => ({ supported: true, enabled, accelerator })),
      setEnabled: vi.fn(async (next: boolean) => {
        if (conflict) return { supported: true, enabled, accelerator, reason: 'conflict' as const }
        enabled = next
        return { supported: true, enabled, accelerator }
      }),
      onRequested: (listener: () => void) => { wake = listener; return () => {} }
    }
    const float = {
      get: vi.fn(async () => ({ supported: true, enabled: floating })),
      setEnabled: vi.fn(async (next: boolean) => {
        floating = next
        return { supported: true, enabled: floating }
      }).mockRejectedValueOnce(new Error('denied'))
    }
    const client = { request: vi.fn(async () => { throw new Error('unused') }) }
    const environment = { client, desktop: { quickAskShortcut: shortcut, quickAskFloat: float } } as unknown as BusinessEnvironment
    await act(async () => { root.render(<LoomApp environment={environment} initialSettingsSection="preferences"/>) })
    await act(async () => { await vi.dynamicImportSettled() })
    const block = document.querySelector('section[aria-labelledby="settings-quick-ask"]')!
    expect(block.textContent).toContain('Ctrl/Cmd+Shift+K')
    expect(block.textContent).toContain('Ctrl/Cmd+Alt+Shift+J')
    const toggle = (label: string) => block.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!
    const hotkey = toggle('全局快问快捷键'), entry = toggle('快问悬浮入口')
    await act(async () => { hotkey.click(); hotkey.click(); entry.click() })
    expect(shortcut.setEnabled).toHaveBeenCalledExactlyOnceWith(true)
    expect(block.textContent).toContain('该快捷键已被占用')
    expect(block.textContent).toContain('悬浮入口设置未生效')
    expect(hotkey.getAttribute('aria-checked')).toBe('false')
    conflict = false
    await act(async () => { hotkey.click(); entry.click() })
    expect(hotkey.getAttribute('aria-checked')).toBe('true')
    expect(entry.getAttribute('aria-checked')).toBe('true')
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="settings-close"]')!.click() })
    floating = false
    await act(async () => { wake() })
    await openQuickSettings()
    expect(document.querySelector('[data-testid="quick-ask-system-shortcut"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('[data-testid="quick-ask-float-entry"]')?.getAttribute('aria-pressed')).toBe('false')
  })

  it('omits the entire quick ask preferences block on Web', async () => {
    const client = { request: vi.fn(async () => { throw new Error('unused') }) }
    await act(async () => { root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment} initialSettingsSection="preferences"/>) })
    await act(async () => { await vi.dynamicImportSettled() })
    expect(document.querySelector('#settings-shortcuts')).not.toBeNull()
    expect(document.querySelector('section[aria-labelledby="settings-quick-ask"]')).toBeNull()
  })

  it('keeps the system shortcut off by default and only opts in from the real QuickAsk button', async () => {
    const listeners = new Set<() => void>()
    const unsubscribe = vi.fn(() => {})
    const setEnabled = vi.fn(async (enabled: boolean) => ({ supported: true, enabled, accelerator: 'CommandOrControl+Alt+Shift+J' }))
    const bridge = {
      get: vi.fn(async () => ({ supported: true, enabled: setEnabled.mock.calls.at(-1)?.[0] ?? false, accelerator: 'CommandOrControl+Alt+Shift+J' })),
      setEnabled,
      onRequested: vi.fn((listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener); unsubscribe() }
      })
    }
    const client = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    const environment = { client, desktop: { quickAskShortcut: bridge } } as unknown as BusinessEnvironment
    await act(async () => { root.render(<LoomApp environment={environment}/>) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(listeners.size).toBe(1)
    expect(setEnabled).not.toHaveBeenCalled()
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    await openQuickSettings()
    const toggle = () => document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-system-shortcut"]')!
    expect(toggle().getAttribute('aria-pressed')).toBe('false')
    expect(toggle().textContent).toContain('开启系统级快捷键')

    await act(async () => { toggle().click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(setEnabled).toHaveBeenCalledExactlyOnceWith(true)
    expect(toggle().getAttribute('aria-pressed')).toBe('true')
    expect(toggle().textContent).toContain('关闭系统级快捷键')
    expect(toggle().parentElement?.textContent).toContain('Ctrl/Cmd+Alt+Shift+J')

    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-close"]')!.click() })
    expect(dialog()).toBeNull()
    const returnTarget = document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!
    returnTarget.focus()
    await act(async () => { for (const listener of listeners) listener() })
    expect(dialog()).not.toBeNull()
    expect(document.activeElement).toBe(textarea())

    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-close"]')!.click() })
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })) })
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()
    await act(async () => { for (const listener of listeners) listener() })
    expect(dialog()).toBeNull()
    expect(document.querySelector('[role="dialog"]')).not.toBeNull()

    // Connection switch releases the previous opt-in instead of waking the new client.
    const nextClient = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    await act(async () => { root.render(<LoomApp environment={{ client: nextClient, desktop: { quickAskShortcut: bridge } } as unknown as BusinessEnvironment}/>) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(setEnabled).toHaveBeenLastCalledWith(false)

    await act(async () => { root.unmount() })
    expect(listeners.size).toBe(0)
    // The old client and the replacement each own exactly one subscription.
    expect(unsubscribe).toHaveBeenCalledTimes(2)
    root = createRoot(host)
  })

  it('does not render the system opt-in on Web environments or unsupported desktops', async () => {
    const client = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    const unsupported = { get: vi.fn(async () => ({ supported: false, enabled: false, accelerator: null })), setEnabled: vi.fn(), onRequested: vi.fn(() => () => {}) }
    await act(async () => { root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    expect(document.querySelector('[data-testid="quick-ask-system-shortcut"]')).toBeNull()
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-close"]')!.click() })
    await act(async () => { root.render(<LoomApp environment={{ client, desktop: { quickAskShortcut: unsupported } } as unknown as BusinessEnvironment}/>) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    expect(document.querySelector('[data-testid="quick-ask-system-shortcut"]')).toBeNull()
  })

  it('keeps the in-app shortcut and shows a refusal notice once when system registration conflicts', async () => {
    const bridge = {
      get: vi.fn(async () => ({ supported: true, enabled: false, accelerator: 'CommandOrControl+Alt+Shift+J' })),
      setEnabled: vi.fn(async () => ({ supported: true, enabled: false, accelerator: 'CommandOrControl+Alt+Shift+J', reason: 'conflict' as const })),
      onRequested: vi.fn(() => () => {})
    }
    const client = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    await act(async () => { root.render(<LoomApp environment={{ client, desktop: { quickAskShortcut: bridge } } as unknown as BusinessEnvironment}/>) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    await openQuickSettings()
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-system-shortcut"]')!.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-system-shortcut"]')!
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.parentElement?.textContent).toContain('该快捷键已被占用')
    expect(document.querySelectorAll('[role="alertdialog"], [role="dialog"][data-slot="dialog"]').length).toBe(1)

    await press(document, 'Escape')
    expect(dialog()).not.toBeNull()
    expect(dialog()?.querySelector('.ln-qa-settings')).toBeNull()
    await press(document, 'Escape')
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(dialog()).toBeNull()
    const mac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform)
    const quick = new KeyboardEvent('keydown', { key: 'k', shiftKey: true, [mac ? 'metaKey' : 'ctrlKey']: true, bubbles: true, cancelable: true })
    await act(async () => { window.dispatchEvent(quick) })
    expect(quick.defaultPrevented).toBe(true)
    expect(dialog()).not.toBeNull()

    // The UI request surfaces the refusal once, within the real dialog only.
    await openQuickSettings()
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-system-shortcut"]')!.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(bridge.setEnabled).toHaveBeenCalledTimes(2)
    expect(document.querySelectorAll('[data-testid="quick-ask-dialog"]')).toHaveLength(1)
  })

  it('keeps the floating entry independently off by default, wakes one shared dialog, and cleans up on switch and unmount', async () => {
    const listeners = new Set<() => void>()
    const unsubscribe = vi.fn(() => {})
    const shortcutSet = vi.fn(async (enabled: boolean) => ({ supported: true, enabled, accelerator: 'CommandOrControl+Alt+Shift+J' }))
    const shortcutBridge = {
      get: vi.fn(async () => ({ supported: true, enabled: shortcutSet.mock.calls.at(-1)?.[0] ?? false, accelerator: 'CommandOrControl+Alt+Shift+J' })),
      setEnabled: shortcutSet,
      onRequested: vi.fn((listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener); unsubscribe() }
      })
    }
    const floatSet = vi.fn(async (enabled: boolean) => ({ supported: true, enabled }))
    const floatBridge = {
      get: vi.fn(async () => ({ supported: true, enabled: floatSet.mock.calls.at(-1)?.[0] ?? false })),
      setEnabled: floatSet
    }
    const makeClient = () => ({ request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) })
    const a = makeClient(), b = makeClient()
    await act(async () => {
      root.render(<LoomApp environment={{ client: a, desktop: { quickAskShortcut: shortcutBridge, quickAskFloat: floatBridge } } as unknown as BusinessEnvironment}/>)
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(listeners.size).toBe(1)
    expect(shortcutSet).not.toHaveBeenCalled()
    expect(floatSet).not.toHaveBeenCalled()
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    await openQuickSettings()
    const floatToggle = () => document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-float-entry"]')!
    expect(floatToggle().getAttribute('aria-pressed')).toBe('false')
    expect(floatToggle().textContent).toContain('开启悬浮入口')

    // Enabling the floating entry leaves the system shortcut untouched and still off.
    await act(async () => { floatToggle().click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(floatSet).toHaveBeenCalledExactlyOnceWith(true)
    expect(shortcutSet).not.toHaveBeenCalled()
    expect(floatToggle().getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-system-shortcut"]')!.getAttribute('aria-pressed')).toBe('false')
    expect(listeners.size).toBe(1)

    // The float wake uses the single shared listener while the system shortcut is still off.
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-close"]')!.click() })
    expect(dialog()).toBeNull()
    await act(async () => { for (const listener of listeners) listener() })
    expect(dialog()).not.toBeNull()
    expect(listeners.size).toBe(1)

    // Both opt-ins on still share one listener and one dialog; disabling the float keeps the system wake.
    await openQuickSettings()
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-system-shortcut"]')!.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(shortcutSet).toHaveBeenCalledExactlyOnceWith(true)
    expect(listeners.size).toBe(1)
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-float-entry"]')!.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(floatSet).toHaveBeenLastCalledWith(false)
    expect(shortcutSet).toHaveBeenCalledTimes(1)
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-close"]')!.click() })
    await act(async () => { for (const listener of listeners) listener() })
    expect(dialog()).not.toBeNull()
    expect(document.querySelectorAll('[data-testid="quick-ask-dialog"]')).toHaveLength(1)

    // Re-enable the float, then switch connections: both owned opt-ins are released, never left on for the next client.
    await openQuickSettings()
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-float-entry"]')!.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(floatSet).toHaveBeenLastCalledWith(true)
    await act(async () => {
      root.render(<LoomApp environment={{ client: b, desktop: { quickAskShortcut: shortcutBridge, quickAskFloat: floatBridge } } as unknown as BusinessEnvironment}/>)
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(shortcutSet).toHaveBeenLastCalledWith(false)
    expect(floatSet).toHaveBeenLastCalledWith(false)
    expect(listeners.size).toBe(1)
    expect(dialog()).toBeNull()

    await act(async () => { root.unmount() })
    expect(listeners.size).toBe(0)
    expect(unsubscribe).toHaveBeenCalledTimes(2)
    root = createRoot(host)
  })

  it('does not let a stale floating-entry read or toggle survive a client switch', async () => {
    const listeners = new Set<() => void>()
    let finishRead!: (state: { supported: boolean; enabled: boolean }) => void
    const slowFloat = {
      get: vi.fn(() => new Promise<{ supported: boolean; enabled: boolean }>(resolve => { finishRead = resolve })),
      setEnabled: vi.fn(async (enabled: boolean) => ({ supported: true, enabled }))
    }
    const shortcutBridge = {
      get: vi.fn(async () => ({ supported: true, enabled: false, accelerator: 'CommandOrControl+Alt+Shift+J' })),
      setEnabled: vi.fn(async (enabled: boolean) => ({ supported: true, enabled, accelerator: 'CommandOrControl+Alt+Shift+J' })),
      onRequested: vi.fn((listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } })
    }
    const makeClient = () => ({ request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) })
    const a = makeClient(), b = makeClient()
    await act(async () => {
      root.render(<LoomApp environment={{ client: a, desktop: { quickAskShortcut: shortcutBridge, quickAskFloat: slowFloat } } as unknown as BusinessEnvironment}/>)
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    expect(document.querySelector('[data-testid="quick-ask-float-entry"]')).toBeNull()

    const freshFloat = { get: vi.fn(async () => ({ supported: true, enabled: false })), setEnabled: vi.fn(async (enabled: boolean) => ({ supported: true, enabled })) }
    await act(async () => {
      root.render(<LoomApp environment={{ client: b, desktop: { quickAskShortcut: shortcutBridge, quickAskFloat: freshFloat } } as unknown as BusinessEnvironment}/>)
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await act(async () => { finishRead({ supported: true, enabled: true }) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    await openQuickSettings()
    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-float-entry"]')!
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-close"]')!.click() })
    await act(async () => { for (const listener of listeners) listener() })
    expect(dialog()).toBeNull()
    expect(freshFloat.setEnabled).not.toHaveBeenCalled()
  })

  it('hides the floating entry on Web and unsupported desks, and reports a rejected toggle without changing state', async () => {
    const client = { request: vi.fn(async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : Promise.reject(new Error('unused'))) }
    const shortcutBridge = {
      get: vi.fn(async () => ({ supported: true, enabled: false, accelerator: 'CommandOrControl+Alt+Shift+J' })),
      setEnabled: vi.fn(async (enabled: boolean) => ({ supported: true, enabled, accelerator: 'CommandOrControl+Alt+Shift+J' })),
      onRequested: vi.fn(() => () => {})
    }
    await act(async () => { root.render(<LoomApp environment={{ client } as unknown as BusinessEnvironment}/>) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    expect(document.querySelector('[data-testid="quick-ask-float-entry"]')).toBeNull()
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-close"]')!.click() })

    const unsupported = { get: vi.fn(async () => ({ supported: false, enabled: false })), setEnabled: vi.fn(async () => ({ supported: false, enabled: false })) }
    await act(async () => {
      root.render(<LoomApp environment={{ client, desktop: { quickAskShortcut: shortcutBridge, quickAskFloat: unsupported } } as unknown as BusinessEnvironment}/>)
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    expect(document.querySelector('[data-testid="quick-ask-float-entry"]')).toBeNull()
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-close"]')!.click() })

    const rejecting = { get: vi.fn(async () => ({ supported: true, enabled: false })), setEnabled: vi.fn(async () => { throw new Error('denied') }) }
    await act(async () => {
      root.render(<LoomApp environment={{ client, desktop: { quickAskShortcut: shortcutBridge, quickAskFloat: rejecting } } as unknown as BusinessEnvironment}/>)
    })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-trigger"]')!.click() })
    await openQuickSettings()
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-float-entry"]')!.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="quick-ask-float-entry"]')!
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(toggle.parentElement?.textContent).toContain('悬浮入口设置未生效')
    expect(document.querySelectorAll('[data-testid="quick-ask-dialog"]')).toHaveLength(1)
  })
})
