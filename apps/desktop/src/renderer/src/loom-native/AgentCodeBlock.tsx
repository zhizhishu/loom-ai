import { memo, useEffect, useId, useRef, useState } from 'react'
import { writeClipboardText } from '../clipboard'
import { Icon } from './icons'
import { useInterfaceLanguage } from '../interface-language'

/**
 * Counterpart of Mikka `components/agents/code-block.tsx`: one rounded shell with a small header
 * (file icon + language + writing state + copy action), then a scrolling line-numbered viewport.
 * LOOM still has no highlighter dependency, so token colouring is deliberately left out; the copy,
 * streaming affordance, line numbers and max-height viewport are copied because they are pure UI.
 */
export const AgentCodeBlock = memo(function AgentCodeBlock({ code, language = 'text', isStreaming = false }: {
  code: string; language?: string; isStreaming?: boolean
}) {
  const [copyState, setCopyState] = useState<'idle' | 'done' | 'failed'>('idle')
  const copyTimer = useRef<number | undefined>(undefined)
  const lines = code.split('\n')
  const windowed = lines.length > 120
  const firstLines = windowed ? lines.slice(0, 60) : lines
  const remainder = windowed ? lines.slice(60) : []
  const details = useRef<HTMLDetailsElement>(null)
  const detailsId = useId()
  const [expanded, setExpanded] = useState(false)
  const english = useInterfaceLanguage() === 'en'
  useEffect(() => { if (!windowed) setExpanded(false) }, [windowed])

  useEffect(() => () => {
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
  }, [])

  const copy = async (): Promise<void> => {
    const ok = await writeClipboardText(code)
    setCopyState(ok ? 'done' : 'failed')
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopyState('idle'), 1800)
  }

  const copyLabel = copyState === 'done' ? '已复制代码' : copyState === 'failed' ? '复制受限，请手动选择复制' : '复制代码'
  return <div className="ln-agent-code" data-language={language.toLowerCase()} data-status={isStreaming ? 'streaming' : 'complete'} aria-busy={isStreaming || undefined}>
    <div className="ln-agent-code-head">
      <Icon name="file" size={14}/>
      <span className="ln-agent-code-language">{language}</span>
      {isStreaming && <span className="ln-agent-code-writing" role="status">正在编写</span>}
      {windowed && <button type="button" aria-controls={detailsId} aria-expanded={expanded}
        onClick={() => { if (details.current) details.current.open = !details.current.open }}>
        {expanded ? (english ? 'Collapse code' : '收起代码') : (english ? `Show remaining ${remainder.length} lines` : `展开剩余 ${remainder.length} 行`)}
      </button>}
      <button type="button" className="ln-agent-code-copy" aria-label={copyLabel} title={copyLabel} onClick={() => { void copy() }}>
        <Icon name={copyState === 'done' ? 'check' : 'copy'} size={14}/>
      </button>
    </div>
    <div className="ln-agent-code-viewport" role={isStreaming ? 'log' : undefined} aria-live={isStreaming ? 'polite' : undefined}>
      <pre data-agent-code-pre><code>{firstLines.map((line, index) => <span className="ln-agent-code-line" key={index}><span className="ln-agent-code-line-no" aria-hidden="true">{index + 1}</span><span className="ln-agent-code-line-text">{line || ' '}</span></span>)}</code></pre>
      {/* Native details can be opened by browser Find and by transcript range navigation.
          One text node keeps the full tail searchable without mounting per-line spans. */}
      {windowed && <details ref={details} id={detailsId} onToggle={event => setExpanded(event.currentTarget.open)}>
        <summary style={{ display: 'none' }}>{english ? 'Remaining lines' : '剩余代码'}</summary>
        <pre data-agent-code-pre><code><span className="ln-agent-code-line" style={{ lineHeight: '20px' }}>
          <span className="ln-agent-code-line-no" aria-hidden="true">{expanded ? remainder.map((_, i) => i + 61).join('\n') : ''}</span>
          <span className="ln-agent-code-line-text">{remainder.join('\n')}</span>
        </span></code></pre>
      </details>}
    </div>
  </div>
})
