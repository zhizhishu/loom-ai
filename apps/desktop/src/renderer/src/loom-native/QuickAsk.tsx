import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useUiText } from '../interface-language'
import { Avatar } from './Avatar'
import { FormMessage } from './Controls'
import { QuickCapture } from './QuickCapture'
import { Icon } from './icons'
import {
  cycleQuickAskAgent,
  defaultQuickAskAgentId,
  quickAskAgents,
  readQuickAskDraft,
  type QuickAskDrafts
} from './quick-ask'
import type { AgentProfile } from './types'

export type QuickAskProps = {
  open: boolean
  theme?: 'day' | 'night'
  agents: readonly AgentProfile[]
  initialAgentId?: string | null
  drafts: QuickAskDrafts
  onDraft(agentId: string, text: string): void
  onClose(): void
  onSubmit(input: { agentId: string; text: string; files?: File[] }): void
  busy?: boolean
  error?: string | null
  /** Changes when the connection/account changes; confirmed captures are cleared. */
  connection?: unknown
  /** Opener captured before the modal mounts; Esc/close returns focus here. */
  returnFocus?: HTMLElement | null
}

/** Lightweight in-app quick ask. It only creates a new thread and fills its
 * draft through the caller's existing composer state; it never sends directly
 * and never touches the currently selected thread's draft or attachments.
 * Interaction reference: rokbot `packages/web-ui/src/components/workspace/SpotlightShell.tsx`
 * (MIT, see LICENSES.md); LOOM keeps its own dialog, state and handoff contract. */
export function QuickAsk({
  open,
  theme = 'day',
  agents,
  initialAgentId = null,
  drafts,
  onDraft,
  onClose,
  onSubmit,
  busy = false,
  error = null,
  connection,
  returnFocus = null
}: QuickAskProps) {
  const t = useUiText()
  const available = useMemo(() => quickAskAgents(agents), [agents])
  const [selectedId, setSelectedId] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [capture, setCapture] = useState<{ agentId: string; connection: unknown; open: boolean; file: File } | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const composingRef = useRef(false)

  const fallbackId = defaultQuickAskAgentId(available, initialAgentId)
  const activeId = available.some(agent => agent.agentId === selectedId) ? selectedId : fallbackId
  const selected = available.find(agent => agent.agentId === activeId) ?? null
  const draft = readQuickAskDraft(drafts, activeId)
  const confirmedFile = capture && capture.open && capture.agentId === activeId && capture.connection === connection ? capture.file : null

  useEffect(() => {
    if (!open) return
    setSelectedId(current => available.some(agent => agent.agentId === current) ? current : fallbackId)
  }, [open, available, fallbackId])

  useEffect(() => {
    if (!open) {
      setPickerOpen(false)
      composingRef.current = false
    }
  }, [open])

  useEffect(() => {
    setCapture(null)
    if (!open) setSelectedId('')
  }, [activeId, open, initialAgentId])

  useEffect(() => { setCapture(null) }, [connection])

  const handleOpenAutoFocus = (event: Event) => {
    const active = document.activeElement
    if (active instanceof HTMLElement && active !== document.body && !active.closest('[data-testid="quick-ask-dialog"]')) openerRef.current = active
    if (textareaRef.current && !textareaRef.current.disabled) {
      event.preventDefault()
      textareaRef.current.focus()
    }
  }

  const handleCloseAutoFocus = (event: Event) => {
    const target = returnFocus && returnFocus.isConnected ? returnFocus : openerRef.current
    if (target && target.isConnected) {
      event.preventDefault()
      target.focus({ preventScroll: true })
    }
  }

  const handleOpenChange = (next: boolean) => {
    if (next) return
    if (composingRef.current) {
      composingRef.current = false
      return
    }
    onClose()
  }

  const handleContentKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
    const native = event.nativeEvent
    composingRef.current = Boolean(native.isComposing || native.keyCode === 229)
    if (composingRef.current) return
    if (event.key === 'Escape' && pickerOpen) {
      event.preventDefault()
      event.stopPropagation()
      setPickerOpen(false)
      triggerRef.current?.focus()
    }
  }

  const chooseAgent = (agentId: string) => {
    if (busy) return
    setCapture(null)
    setPickerOpen(false)
    setSelectedId(agentId)
    textareaRef.current?.focus()
  }

  const submit = () => {
    if (busy || !selected || (!draft.trim() && !confirmedFile)) return
    setPickerOpen(false)
    onSubmit({ agentId: selected.agentId, text: draft, ...(confirmedFile ? { files: [confirmedFile] } : {}) })
  }

  const onTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) { composingRef.current = true; return }
    if (event.defaultPrevented) return
    if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      // Forward Tab cycles assistants only while the question input is focused.
      // Shift+Tab is left to the browser so keyboard users can leave the input
      // for the close/action controls; with one assistant Tab is also normal.
      if (available.length > 1 && !busy) {
        event.preventDefault()
        const nextId = cycleQuickAskAgent(available, activeId, 1)
        if (nextId) { setCapture(null); setSelectedId(nextId) }
      }
      return
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      event.preventDefault()
      submit()
    }
  }

  return <Dialog.Root open={open} onOpenChange={handleOpenChange}>
    <Dialog.Portal>
      <div className="ln-portal" data-theme={theme}>
        <Dialog.Overlay className="ln-modal-backdrop ln-nested-backdrop"/>
        <Dialog.Content className="ln-dialog ln-search-dialog" data-slot="dialog" data-testid="quick-ask-dialog"
          aria-describedby={undefined} aria-busy={busy}
          onOpenAutoFocus={handleOpenAutoFocus} onCloseAutoFocus={handleCloseAutoFocus}
          onKeyDownCapture={handleContentKeyDownCapture}>
          <header>
            <Dialog.Title>{t('快问')}</Dialog.Title>
            <button type="button" className="ln-icon-button" data-testid="quick-ask-close" aria-label={t('关闭（Esc）')} title={t('关闭（Esc）')} onClick={onClose}>
              <Icon name="close"/>
            </button>
          </header>
          <div className="ln-computer-target">
            <button ref={triggerRef} type="button" className="ln-choice" data-testid="quick-ask-agent-select"
              aria-haspopup="listbox" aria-expanded={pickerOpen} aria-label={t('选择助手')}
              disabled={busy || !available.length} onClick={() => setPickerOpen(value => !value)}>
              {selected && <Avatar agent={selected} size={24}/>}
              <span>{selected ? selected.displayName : t('选择助手')}</span>
              <Icon name="down" size={13}/>
            </button>
            <span className="ln-computer-target-hint">{selected?.teamRole || t('助手')}</span>
          </div>
          {pickerOpen && <div role="listbox" data-testid="quick-ask-picker" aria-label={t('助手')} className="ln-global-search-results">
            {available.length === 0
              ? <div className="ln-search-empty"><Icon name="search" size={28}/><p>{t('还没有可选的助手')}</p></div>
              : available.map(agent => <button key={agent.agentId} type="button" role="option" disabled={busy}
                aria-selected={agent.agentId === activeId} className="ln-global-search-hit"
                onMouseDown={event => event.preventDefault()} onClick={() => chooseAgent(agent.agentId)}>
                <Avatar agent={agent} size={32}/>
                <span><strong>{agent.displayName}</strong>{agent.teamRole && <small>{agent.teamRole}</small>}</span>
                {agent.agentId === activeId && <Icon name="check" size={14}/>}
              </button>)}
          </div>}
          <label className="ln-field">
            <span>{t('问题')}</span>
            <textarea ref={textareaRef} value={draft} rows={4} disabled={busy || !selected}
              placeholder={t('写下要交给助手的问题…')}
              onChange={event => { if (activeId) onDraft(activeId, event.target.value) }}
              onKeyDown={onTextareaKeyDown}
              onCompositionStart={() => { composingRef.current = true }}
              onCompositionEnd={() => { composingRef.current = false }}/>
          </label>
          <QuickCapture key={activeId} disabled={!open || busy || !selected} file={confirmedFile}
            onFile={file => { setCapture(current => file && open && !busy ? { agentId: activeId, connection, open, file } : (current?.agentId === activeId ? null : current)) }}/>
          <p className="ln-computer-target-hint">{t('Tab 切助手，Shift+Tab 离开输入框，Esc 收起。')}</p>
          <p className="ln-computer-target-hint">{t('会新开独立对话并填入草稿，原对话、草稿和附件不受影响；不会自动发送消息或消耗模型额度。')}</p>
          {error && <FormMessage error>{error}</FormMessage>}
          <div className="ln-form-actions">
            <button type="button" className="ln-action" onClick={onClose}>{t('取消')}</button>
            <button type="button" className="ln-action is-primary" data-testid="quick-ask-submit"
              disabled={busy || !selected || (!draft.trim() && !confirmedFile)} onClick={submit}>
              {busy ? t('正在新建…') : selected ? t('交给 {0}', selected.displayName) : t('交给某个助手')}
            </button>
          </div>
        </Dialog.Content>
      </div>
    </Dialog.Portal>
  </Dialog.Root>
}
