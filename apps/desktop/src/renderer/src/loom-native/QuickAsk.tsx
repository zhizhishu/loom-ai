import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { PendingAttachments, addPickedAttachments, pasteAttachments } from './UserAttachments'
import { USER_ATTACHMENT_ACCEPT } from './user-attachments'
import './quick-ask.css'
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
  type QuickAskDrafts,
  type QuickAskHandoffInput
} from './quick-ask'
import type { AgentProfile } from './types'

type QuickAskToggle = {
  enabled: boolean
  busy?: boolean
  refusal?: 'conflict' | 'rejected' | null
  onSetEnabled(enabled: boolean): void
}

export type QuickAskProps = {
  open: boolean
  theme?: 'day' | 'night'
  agents: readonly AgentProfile[]
  initialAgentId?: string | null
  drafts: QuickAskDrafts
  onDraft(agentId: string, text: string): void
  onClose(): void
  onSubmit(input: QuickAskHandoffInput & { sendNow?: true }): void | Promise<void>
  busy?: boolean
  error?: string | null
  /** Changes when the connection/account changes; confirmed captures are cleared. */
  connection?: unknown
  /** Opener captured before the modal mounts; Esc/close returns focus here. */
  returnFocus?: HTMLElement | null
  /** Opt-in system shortcut state; omitted when the desktop bridge is unavailable. */
  systemShortcut?: QuickAskToggle
  /** Independent opt-in floating entry; omitted on Web and unsupported hosts. */
  floatingEntry?: QuickAskToggle
}

/** Both actions target a new conversation. Enter sends; Ctrl/Cmd+Enter stays draft-only.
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
  returnFocus = null,
  systemShortcut,
  floatingEntry
}: QuickAskProps) {
  const t = useUiText()
  const available = useMemo(() => quickAskAgents(agents), [agents])
  const [selectedId, setSelectedId] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const [highlight, setHighlight] = useState(0)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [captureHost, setCaptureHost] = useState<HTMLSpanElement | null>(null)
  const [attachments, setAttachments] = useState<{ agentId: string; scopeGeneration: number; files: File[] } | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const settingsTrigger = useRef<HTMLButtonElement>(null)
  const optionId = useId()
  const [capture, setCapture] = useState<{ agentId: string; scopeGeneration: number; file: File } | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const openRef = useRef(open)
  openRef.current = open
  const composingRef = useRef(false)
  const submittingScope = useRef<number | null>(null)
  // Monotonic connection generation: A -> B -> A still invalidates captures from the first A,
  // even when the connection object identity returns to the earlier value.
  const connectionValueRef = useRef(connection)
  const scopeGenerationRef = useRef(0)
  if (!Object.is(connectionValueRef.current, connection)) {
    connectionValueRef.current = connection
    scopeGenerationRef.current += 1
  }
  const scopeGeneration = scopeGenerationRef.current

  const fallbackId = defaultQuickAskAgentId(available, initialAgentId)
  const activeId = available.some(agent => agent.agentId === selectedId) ? selectedId : fallbackId
  const selected = available.find(agent => agent.agentId === activeId) ?? null
  const draft = readQuickAskDraft(drafts, activeId)
  const confirmedFile = capture && open && capture.agentId === activeId && capture.scopeGeneration === scopeGeneration ? capture.file : null
  const files = attachments && open && attachments.agentId === activeId && attachments.scopeGeneration === scopeGeneration ? attachments.files : []
  const updateFiles = (next: File[]) => {
    if (open && !busy && activeId) setAttachments({ agentId: activeId, scopeGeneration, files: next })
  }
  const needle = filter.trim().normalize('NFKC').toLowerCase()
  const filtered = available.filter(agent => `${agent.displayName} ${agent.teamRole ?? ''}`.normalize('NFKC').toLowerCase().includes(needle))
  const cursor = Math.max(0, Math.min(highlight, filtered.length - 1))
  useLayoutEffect(() => {
    const field = textareaRef.current
    if (!field || !open) return
    field.style.height = 'auto'
    field.style.height = `${Math.max(60, Math.min(field.scrollHeight, 180))}px`
  }, [open, draft, captureHost])
  useLayoutEffect(() => {
    if (open && textareaRef.current && !textareaRef.current.disabled && document.activeElement !== textareaRef.current) {
      textareaRef.current.focus()
    }
  }, [open])
  useEffect(() => {
    if (pickerOpen) document.getElementById(`${optionId}-${cursor}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [cursor, pickerOpen, optionId, needle])

  useEffect(() => {
    if (!open) return
    setSelectedId(current => available.some(agent => agent.agentId === current) ? current : fallbackId)
  }, [open, available, fallbackId])

  useEffect(() => {
    if (!open) {
      setPickerOpen(false); setSettingsOpen(false); setFilter('')
      composingRef.current = false
    }
  }, [open])

  useEffect(() => {
    setCapture(null); setAttachments(null)
    if (!open) setSelectedId('')
  }, [activeId, open, scopeGeneration])

  const handleOpenAutoFocus = (event: Event) => {
    const active = document.activeElement
    if (active instanceof HTMLElement && active !== document.body && !active.closest('[data-testid="quick-ask-dialog"]')) openerRef.current = active
    if (textareaRef.current && !textareaRef.current.disabled) {
      event.preventDefault()
      textareaRef.current.focus()
    }
  }

  const handleCloseAutoFocus = (event: Event) => {
    if (openRef.current) {
      event.preventDefault()
      textareaRef.current?.focus()
      return
    }
    const target = returnFocus && returnFocus.isConnected ? returnFocus : openerRef.current
    if (target && target.isConnected) {
      event.preventDefault()
      target.focus({ preventScroll: true })
    }
  }

  const handleOpenChange = (next: boolean) => {
    if (!next) onClose()
  }

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    const reviewClose = dialogRef.current?.querySelector<HTMLButtonElement>(
      '[data-testid="quick-capture-review-dialog"] [data-testid="quick-capture-review-close"]'
    )
    // Radix runs on document capture. Don't let QuickCapture also handle this key on bubble.
    if (reviewClose) event.stopPropagation()
    if (event.defaultPrevented || event.repeat || composingRef.current || event.isComposing || event.keyCode === 229) {
      event.preventDefault()
      return
    }
    if (reviewClose) {
      event.preventDefault()
      const reviewTrigger = dialogRef.current?.querySelector<HTMLButtonElement>(
        '[data-testid="quick-capture-open-review"][aria-pressed="true"], [data-testid="quick-capture-open-previous"][aria-pressed="true"]'
      )
      reviewClose.click()
      reviewTrigger?.focus({ preventScroll: true })
      return
    }
    if (settingsOpen) {
      event.preventDefault(); setSettingsOpen(false); settingsTrigger.current?.focus(); return
    }
    if (!pickerOpen) return
    event.preventDefault()
    setPickerOpen(false)
    triggerRef.current?.focus()
  }

  const chooseAgent = (agentId: string) => {
    if (busy) return
    setPickerOpen(false)
    if (agentId !== activeId) {
      setCapture(null)
      setSelectedId(agentId)
    }
    textareaRef.current?.focus()
  }

  const canSubmit = !busy && !!selected && Boolean(draft.trim() || confirmedFile || files.length)
  const submit = async (sendNow = false) => {
    if (!canSubmit || !selected || composingRef.current || submittingScope.current === scopeGeneration) return
    submittingScope.current = scopeGeneration
    setPickerOpen(false)
    const outgoing = confirmedFile ? [...files, confirmedFile] : files
    const input = { agentId: selected.agentId, text: draft, ...(outgoing.length ? { files: outgoing } : {}) }
    try {
      await onSubmit(sendNow ? { ...input, sendNow: true } : input)
    } finally {
      if (submittingScope.current === scopeGeneration) submittingScope.current = null
    }
  }

  const onTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.defaultPrevented) return
    if (event.key === 'Tab' && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      // Forward Tab cycles assistants only while the question input is focused.
      // Shift+Tab is left to the browser so keyboard users can leave the input
      // for the close/action controls; with one assistant Tab is also normal.
      if (available.length > 1 && !busy) {
        event.preventDefault()
        const nextId = cycleQuickAskAgent(available, activeId, 1)
        if (nextId && nextId !== activeId) { setCapture(null); setSelectedId(nextId) }
      }
      return
    }
    if (event.key === 'Enter' && !event.altKey && !event.shiftKey) {
      event.preventDefault()
      if (event.repeat) return
      if (event.ctrlKey || event.metaKey) void submit(false)
      else void submit(true)
    }
  }

  return <Dialog.Root open={open} onOpenChange={handleOpenChange}>
    <Dialog.Portal>
      <div className="ln-portal" data-theme={theme}>
        <Dialog.Overlay className="ln-modal-backdrop ln-nested-backdrop"/>
        <Dialog.Content ref={dialogRef} className="ln-dialog ln-search-dialog ln-quick-ask" data-slot="dialog" data-testid="quick-ask-dialog"
          aria-describedby={undefined} aria-busy={busy}
          onOpenAutoFocus={handleOpenAutoFocus} onCloseAutoFocus={handleCloseAutoFocus}
          onEscapeKeyDown={handleEscapeKeyDown}>
          <Dialog.Title className="ln-sr-only">{t('快问')}</Dialog.Title>
          <header className="ln-qa-header">
            <button ref={triggerRef} type="button" className="ln-qa-chip" data-testid="quick-ask-agent-select"
              aria-haspopup="listbox" aria-expanded={pickerOpen} aria-label={t('选择助手')}
              disabled={busy || !available.length} onClick={() => {
                setSettingsOpen(false); setFilter(''); setHighlight(Math.max(0, available.findIndex(agent => agent.agentId === activeId)))
                setPickerOpen(value => !value)
              }}>
              {selected && <Avatar agent={selected} size={20}/>}
              <span>{selected ? selected.displayName : t('选择助手')}</span><Icon name="down" size={12}/>
            </button>
            <span className="ln-qa-capture" ref={setCaptureHost}/>
            <div className="ln-qa-utilities">
              {(systemShortcut || floatingEntry) && <button type="button" ref={settingsTrigger} className="ln-qa-circle" data-testid="quick-ask-settings"
                aria-expanded={settingsOpen} aria-label={t('设置')} onClick={() => { setPickerOpen(false); setSettingsOpen(value => !value) }}><Icon name="settings" size={15}/></button>}
              <button type="button" className="ln-qa-circle" data-testid="quick-ask-close" aria-label={t('关闭（Esc）')} title={t('关闭（Esc）')} onClick={onClose}>
                <Icon name="close" size={15}/>
              </button>
            </div>
          </header>
          {settingsOpen && (systemShortcut || floatingEntry) && <div className="ln-qa-settings" role="group" aria-label={t('设置')}>
          {systemShortcut && <div className="ln-computer-target">
            <button type="button" className="ln-action" data-testid="quick-ask-system-shortcut"
              aria-pressed={systemShortcut.enabled} disabled={Boolean(systemShortcut.busy)}
              onClick={() => systemShortcut.onSetEnabled(!systemShortcut.enabled)}>
              {systemShortcut.enabled ? t('关闭系统级快捷键') : t('开启系统级快捷键')}
            </button>
            <span className="ln-computer-target-hint" role="status">
              {systemShortcut.refusal === 'conflict'
                ? t('该快捷键已被占用，应用内 Ctrl/Cmd+Shift+K 仍可使用。')
                : systemShortcut.refusal === 'rejected'
                  ? t('系统拒绝注册，应用内 Ctrl/Cmd+Shift+K 仍可使用。')
                  : systemShortcut.enabled
                    ? t('在其他应用中按 Ctrl/Cmd+Alt+Shift+J 唤起快问。')
                    : t('默认关闭；开启后可在应用外唤起快问。')}
            </span>
          </div>}
          {floatingEntry && <div className="ln-computer-target">
            <button type="button" className="ln-action" data-testid="quick-ask-float-entry"
              aria-pressed={floatingEntry.enabled} disabled={Boolean(floatingEntry.busy)}
              onClick={() => floatingEntry.onSetEnabled(!floatingEntry.enabled)}>
              {floatingEntry.enabled ? t('关闭悬浮入口') : t('开启悬浮入口')}
            </button>
            <span className="ln-computer-target-hint" role="status">
              {floatingEntry.refusal
                ? t('悬浮入口设置未生效，请重试。')
                : floatingEntry.enabled
                  ? t('悬浮入口已开启，点击悬浮入口可唤起快问。')
                  : t('默认关闭；开启后显示桌面悬浮入口，点击可唤起快问。')}
            </span>
          </div>}
          </div>}
          {pickerOpen && <div className="ln-qa-picker" data-testid="quick-ask-picker">
            <input type="search" autoFocus role="combobox" aria-label={t('搜索助手')} placeholder={t('搜索助手')} aria-expanded="true"
              aria-controls={optionId} aria-activedescendant={filtered.length ? `${optionId}-${cursor}` : undefined}
              value={filter} onChange={event => { setFilter(event.target.value); setHighlight(0) }}
              onKeyDown={event => {
                if (!filtered.length || event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault(); setHighlight((cursor + (event.key === 'ArrowDown' ? 1 : -1) + filtered.length) % filtered.length)
                } else if (event.key === 'Enter') { event.preventDefault(); chooseAgent(filtered[cursor].agentId) }
              }}/>
            <div id={optionId} role="listbox" aria-label={t('助手')}>
              {filtered.map((agent, index) => <button key={agent.agentId} id={`${optionId}-${index}`} type="button" role="option" tabIndex={-1}
                disabled={busy} aria-selected={agent.agentId === activeId} data-highlighted={index === cursor}
                onMouseDown={event => event.preventDefault()} onClick={() => chooseAgent(agent.agentId)}>
                <Avatar agent={agent} size={24}/><span>{agent.displayName}</span>
                {agent.agentId === activeId && <Icon name="check" size={14}/>}
              </button>)}
            </div>
            {!filtered.length && <small role="status">{t('还没有可选的助手')}</small>}
          </div>}
          {!selected && <small role="status">{t('还没有可选的助手')}</small>}
          {error && <FormMessage error>{error}</FormMessage>}
          <div className="ln-qa-composer">
            <QuickCapture key={`${activeId}:${scopeGeneration}`} triggerHost={captureHost} scope={connection} disabled={!open || busy || !selected} file={confirmedFile}
              onFile={file => { setCapture(current => {
                if (file && open && !busy && activeId) return { agentId: activeId, scopeGeneration, file }
                return current && current.agentId === activeId && current.scopeGeneration === scopeGeneration ? null : current
              }) }}/>
            {files.length > 0 && <PendingAttachments files={files} onRemove={updateFiles}/>}
            <textarea ref={textareaRef} value={draft} rows={2} autoFocus data-dialog-initial-focus aria-label={t('问题')} disabled={busy || !selected}
              placeholder={t('写下要交给助手的问题…')}
              onFocus={() => { setSettingsOpen(false); setPickerOpen(false) }}
              onChange={event => { if (activeId) onDraft(activeId, event.target.value) }}
              onPaste={event => {
                if (!busy && selected && pasteAttachments(event.clipboardData, files, updateFiles)) { event.preventDefault(); event.stopPropagation() }
              }}
              onKeyDown={onTextareaKeyDown}
              onCompositionStart={() => { composingRef.current = true }}
              onCompositionEnd={() => { composingRef.current = false }}/>
            <div className="ln-qa-actions">
              <input ref={fileInput} type="file" key={`${activeId}:${scopeGeneration}`} hidden multiple accept={USER_ATTACHMENT_ACCEPT} data-testid="quick-ask-file-input"
                onChange={event => { addPickedAttachments(event.target.files, files, updateFiles); event.target.value = '' }}/>
              <button type="button" className="ln-qa-circle" aria-label={t('添加附件，也可以直接粘贴图片')} disabled={busy || !selected}
                onClick={() => fileInput.current?.click()}><Icon name="plus" size={18}/></button>
              <button type="button" className="ln-qa-chip" data-testid="quick-ask-submit" disabled={!canSubmit} onClick={() => void submit(false)}>
                {busy ? t('正在新建…') : <><span aria-hidden="true">↗</span>{t('带到新对话')}{selected && <span className="ln-sr-only"> · {selected.displayName}</span>}</>}
              </button>
              <button type="button" className="ln-qa-circle is-send" data-testid="quick-ask-send-now" aria-label={t('立即发送')}
                disabled={!canSubmit} onClick={() => void submit(true)}><Icon name="up" size={17}/></button>
            </div>
          </div>
          <p className="ln-qa-hint">{t('Tab 切助手 · ↵ 立即发送 · Ctrl+↵ 带到新对话 · Esc 关闭')}</p>
        </Dialog.Content>
      </div>
    </Dialog.Portal>
  </Dialog.Root>
}
