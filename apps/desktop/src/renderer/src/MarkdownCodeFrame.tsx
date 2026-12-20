import { useEffect, useRef, useState, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { AppDialogBody, AppDialogContent, AppDialogFooter, AppDialogHeader } from './AppDialog'
import { CopyIcon } from './CopyIcon'
import { writeClipboardText } from './clipboard'
import { useUiText } from './interface-language'
import { dismissMessageQuoteSelection } from './message-quote-selection'

export function MarkdownCodeFrame({ code, children }: {
  /** Undefined only when trusted inline UI supplies part of the displayed code. */
  code?: string
  children: ReactNode
}): React.JSX.Element {
  const t = useUiText()
  const frameRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const expandRef = useRef<HTMLButtonElement>(null)
  const [expanded, setExpanded] = useState(false)
  const opener = useRef<HTMLButtonElement | null>(null)
  const request = useRef(0)
  const busy = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [status, setStatus] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle')
  const [manualCode, setManualCode] = useState<string | null>(null)

  useEffect(() => {
    busy.current = false
    setStatus('idle')
    setManualCode(null)
    return () => {
      request.current += 1
      clearTimeout(timer.current)
    }
  }, [code])

  const displayedCode = () => code ?? frameRef.current?.querySelector('pre')?.textContent ?? ''

  async function copy(text: string): Promise<void> {
    if (busy.current) return
    busy.current = true
    const current = ++request.current
    clearTimeout(timer.current)
    dismissMessageQuoteSelection()
    setStatus('copying')
    const copied = await writeClipboardText(text)
    // Streaming updates and unmounts invalidate the previous code's feedback.
    if (request.current !== current) return
    busy.current = false
    // File tabs retain their React trees while hidden. A late failure must not
    // open a dialog over the next file, or leave the old button busy on return.
    if (!frameRef.current?.getClientRects().length) {
      setStatus('idle')
      return
    }
    setStatus(copied ? 'copied' : 'failed')
    if (copied) {
      if (!expanded) setManualCode(null)
      timer.current = setTimeout(() => setStatus('idle'), 1800)
    } else {
      setManualCode(text)
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }

  const label = status === 'copied' ? t('已复制代码')
    : status === 'copying' ? t('正在复制代码')
      : status === 'failed' ? t('重试复制代码') : t('复制代码')

  return (
    <div className="markdown-code-frame" ref={frameRef}>
      {children}
      <div className="markdown-code-corner" data-quote-exclude data-file-find-exclude>
        <button
          type="button"
          className="markdown-code-copy"
          ref={buttonRef}
          aria-label={label}
          title={label}
          aria-busy={status === 'copying'}
          disabled={status === 'copying'}
          data-copy-state={status}
          onClick={() => {
            // Normal fences use parser text, never highlighted innerText. Trusted
            // mention UI has no literal placeholder in the copied projection.
            setExpanded(false); opener.current = buttonRef.current
            void copy(displayedCode())
          }}
        >
          <CopyIcon copied={status === 'copied'} />
        </button>
        <button type="button" className="markdown-code-copy" ref={expandRef} aria-haspopup="dialog"
          aria-label={t('展开代码')} title={t('展开代码')}
          disabled={status === 'copying'} onClick={() => { setExpanded(true); setStatus('idle'); clearTimeout(timer.current); opener.current = expandRef.current; setManualCode(displayedCode()) }}>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" aria-hidden="true">
            <path d="M3 6V3h3m4 0h3v3m0 4v3h-3m-4 0H3v-3"/>
          </svg>
        </button>
        <span className="sr-only" role="status">
          {status === 'copied' ? t('代码已复制到剪贴板')
            : status === 'failed' ? t('自动复制未成功，可手动复制') : ''}
        </span>
      </div>
      <Dialog.Root open={manualCode !== null} onOpenChange={open => {
        if (!open) { ++request.current; busy.current = false; setManualCode(null); setStatus('idle') }
      }}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay app-dialog-overlay" />
          <AppDialogContent
            className="markdown-code-manual"
            style={expanded ? { width: 'calc(100vw - 24px)', maxWidth: 'none', maxHeight: 'calc(100dvh - 24px)' } : undefined}
            data-quote-exclude
            data-file-find-exclude
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              inputRef.current?.focus()
              if (!expanded) inputRef.current?.select()
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault()
              opener.current?.focus({ preventScroll: true })
            }}
          >
            <AppDialogHeader
              title={expanded ? t('完整代码') : t('请手动复制')}
              description={expanded && status !== 'failed' ? t('可以浏览、选取或复制完整代码。') : t('未能写入剪贴板。选中下面的代码，按 ⌘C 或 Ctrl+C。')}
              closeLabel={t('关闭')}
            />
            <AppDialogBody>
              <textarea style={expanded ? { width: '100%', height: 'max(72px, calc(100dvh - 210px))', resize: 'none', boxSizing: 'border-box' } : undefined} ref={inputRef} aria-label={t('待复制的完整代码')} readOnly value={manualCode ?? ''} />
            </AppDialogBody>
            <AppDialogFooter>
              <Dialog.Close asChild><button type="button" className="quiet-button">{t('关闭')}</button></Dialog.Close>
              <button type="button" className="quiet-button" disabled={status === 'copying'}
                onClick={() => { if (manualCode !== null) void copy(manualCode) }}>{status === 'copied' ? t('已复制代码') : status === 'copying' ? t('正在复制代码') : expanded && status !== 'failed' ? t('复制代码') : t('重试复制')}</button>
            </AppDialogFooter>
          </AppDialogContent>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  )
}
