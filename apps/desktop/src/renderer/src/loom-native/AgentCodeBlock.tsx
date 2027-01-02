import { memo, useEffect, useId, useMemo, useRef, useState } from 'react'
import { writeClipboardText } from '../clipboard'
import { useInterfaceLanguage } from '../interface-language'
import { Icon } from './icons'
import { HtmlSandboxViewer } from './HtmlSandboxViewer'
import { highlightCodeAst, highlightLinesSync, MAX_AST_LENGTH, type CodeLines, type CodeToken } from './code-highlight'
import './code-highlight.css'

/** Only an affordance check. The sandbox and CSP belong to HtmlSandboxViewer. */
export function isPreviewableMarkup(language: string, code: string): boolean {
  const name = language.trim().toLowerCase()
  if (name !== 'html' && name !== 'htm' && name !== 'svg') return false
  // Require a complete opener, not a doctype, comment, closing tag or streamed prefix.
  const opener = /<!--|<([a-z][\w:.-]*)(?=[\s/>])/gi
  for (let match; (match = opener.exec(code));) {
    if (!match[1]) {
      const end = code.indexOf('-->', opener.lastIndex)
      if (end < 0) return false
      opener.lastIndex = end + 3
      continue
    }
    if (name === 'svg' && match[1].toLowerCase() !== 'svg') continue
    let quote = ''
    for (let i = opener.lastIndex; i < code.length; i++) {
      const ch = code[i]
      if (quote) { if (ch === quote) quote = ''; continue }
      if (ch === '"' || ch === "'") quote = ch
      if (ch === '>') return true
      if (ch === '<') break
    }
  }
  return false
}

function codeLine(tokens: CodeToken[], index: number) {
  return <span className="ln-agent-code-line" key={index}>
    <span className="ln-agent-code-line-no" aria-hidden="true">{index + 1}</span>
    <span className="ln-agent-code-line-text">{tokens.map(({ text, className }, part) =>
      className ? <span className={className} key={part}>{text}</span> : text)}</span>
  </span>
}

export const AgentCodeBlock = memo(function AgentCodeBlock({ code, language = 'text', isStreaming = false }: {
  code: string; language?: string; isStreaming?: boolean
}) {
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'failed'>('idle')
  const copyTimer = useRef<number | undefined>(undefined)
  const details = useRef<HTMLDetailsElement>(null)
  const detailsId = useId()
  const [expanded, setExpanded] = useState(false)
  const [renderTail, setRenderTail] = useState(false)
  const english = useInterfaceLanguage() === 'en'
  const lines = useMemo(() => code.split('\n'), [code])
  const windowed = lines.length > 120
  const count = windowed ? 60 : lines.length
  const [parsed, setParsed] = useState<{ code: string; language: string; rows: CodeLines } | null>(null)
  const exact = !isStreaming && parsed?.code === code && parsed.language === language ? parsed.rows : null
  const rows = useMemo(() => exact ?? highlightLinesSync(renderTail ? lines : lines.slice(0, count), language),
    [exact, lines, language, count, renderTail])
  const previewable = useMemo(() => !isStreaming && isPreviewableMarkup(language, code), [isStreaming, language, code])
  // A click authorizes this exact source, never a later reply reusing the same React node.
  const [preview, setPreview] = useState<{ code: string; language: string; tall: boolean } | null>(null)
  const showing = previewable && preview?.code === code && preview.language === language

  useEffect(() => {
    if (!windowed) { setExpanded(false); setRenderTail(false) }
  }, [windowed])
  useEffect(() => {
    setPreview(null)
    if (isStreaming || code.length > MAX_AST_LENGTH) return
    let cancelled = false
    void highlightCodeAst(code, language).then(result => {
      if (!cancelled && result) setParsed({ code, language, rows: result })
    })
    return () => { cancelled = true }
  }, [code, language, isStreaming])
  useEffect(() => () => {
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
  }, [])

  const copy = async (): Promise<void> => {
    const ok = await writeClipboardText(code)
    setCopyState(ok ? 'done' : 'failed')
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopyState('idle'), 1800)
  }
  const copyLabel = english
    ? copyState === 'done' ? 'Code copied' : copyState === 'failed' ? 'Copy unavailable. Select the code to copy it.' : 'Copy code'
    : copyState === 'done' ? '已复制代码' : copyState === 'failed' ? '复制受限，请手动选择复制' : '复制代码'
  return <div className="ln-agent-code" data-language={language.toLowerCase()} data-status={isStreaming ? 'streaming' : 'complete'} aria-busy={isStreaming || undefined}>
    <div className="ln-agent-code-head">
      <Icon name="file" size={14}/>
      <span className="ln-agent-code-language">{language}</span>
      {isStreaming && <span className="ln-agent-code-writing" role="status">{english ? 'Writing' : '正在编写'}</span>}
      {windowed && !showing && <button type="button" aria-controls={detailsId} aria-expanded={expanded}
        onClick={() => {
          if (!details.current) return
          details.current.open = !details.current.open
          setRenderTail(details.current.open)
        }}>
        {expanded ? (english ? 'Collapse code' : '收起代码') : (english ? `Show remaining ${lines.length - count} lines` : `展开剩余 ${lines.length - count} 行`)}
      </button>}
      {showing && <button type="button" className="ln-agent-code-mode" aria-expanded={preview.tall}
        onClick={() => setPreview({ ...preview, tall: !preview.tall })}>
        <Icon name={preview.tall ? 'up' : 'expand'} size={13}/>
        {preview.tall ? (english ? 'Collapse' : '收起预览') : (english ? 'Expand' : '展开预览')}
      </button>}
      {previewable && <button type="button" className="ln-agent-code-mode" data-testid="agent-code-preview-toggle"
        onClick={() => setPreview(showing ? null : { code, language, tall: false })}>
        <Icon name={showing ? 'file' : 'globe'} size={13}/>
        {showing ? (english ? 'Code' : '代码') : (english ? 'Preview' : '预览')}
      </button>}
      <button type="button" className="ln-agent-code-copy" aria-label={copyLabel} title={copyLabel} onClick={() => { void copy() }}>
        <Icon name={copyState === 'done' ? 'check' : 'copy'} size={14}/>
      </button>
    </div>
    {showing && <HtmlSandboxViewer text={code} fileName={language.trim().toLowerCase() === 'svg' ? 'preview.svg' : 'preview.html'}
      compact={!preview.tall} hideModeSwitch allowFullscreen={false} frameTestId="agent-code-preview-frame"/>}
    <div className="ln-agent-code-viewport" hidden={showing} role={isStreaming ? 'log' : undefined} aria-live={isStreaming ? 'polite' : undefined}>
      <pre data-agent-code-pre><code aria-label={lines.length === 1 && code.length <= 1000 ? code : undefined}>{rows.slice(0, count).map(codeLine)}</code></pre>
      {/* Keep the collapsed tail as one searchable node. Only a manual expansion can
          replace it: native Find / transcript Range navigation still owns that node. */}
      {windowed && <details ref={details} id={detailsId} onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary style={{ display: 'none' }}>{english ? 'Remaining lines' : '剩余代码'}</summary>
        <pre data-agent-code-pre><code>{renderTail ? rows.slice(count).map((row, i) => codeLine(row, count + i)) :
          <span className="ln-agent-code-line" style={{ lineHeight: '20px' }}>
            <span className="ln-agent-code-line-no" aria-hidden="true">{expanded ? lines.slice(count).map((_, i) => i + count + 1).join('\n') : ''}</span>
            <span className="ln-agent-code-line-text">{lines.slice(count).join('\n')}</span>
          </span>}
        </code></pre>
      </details>}
    </div>
  </div>
})
