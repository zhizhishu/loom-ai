import type { ReactNode } from 'react'
import { isArtifactAnnotationQuote, isArtifactSourceQuote, type ArtifactQuote } from './artifact-quote'
import { parseHtmlElementAnchorSelector } from './html-element-anchor'
import { Icon } from './icons'
import { uiAttribute } from '../interface-language'

const percent = (value: number): string => String(Math.round(value * 100) / 100)
const annotationShape = (quote: ArtifactQuote): 'region' | 'pin' | undefined => {
  if (!isArtifactAnnotationQuote(quote)) return undefined
  const selector = quote.selector?.trim() ?? ''
  if (quote.region !== undefined || selector.startsWith('rect:')) return 'region'
  return 'pin'
}
const annotationWords = (quote: ArtifactQuote): string | null => {
  if (!isArtifactAnnotationQuote(quote)) return null
  const area = quote.region
    ? uiAttribute('区域 {0}% · {1}% · {2}% × {3}%', percent(quote.region.x), percent(quote.region.y), percent(quote.region.width), percent(quote.region.height))
    : quote.anchor ? uiAttribute('图钉 {0}% · {1}%', percent(quote.anchor.x), percent(quote.anchor.y)) : ''
  return area ? `${area} · ${quote.text}` : quote.text
}
const sourceWords = (quote: ArtifactQuote): string | null => {
  if (!isArtifactSourceQuote(quote) || !quote.sourceRange) return null
  const id = parseHtmlElementAnchorSelector(quote.selector)
  if (id !== null) {
    return uiAttribute('元素 {0} · 源码 {1}:{2} · {3}', `#${id}`, quote.sourceRange.startLine, quote.sourceRange.startColumn, quote.text)
  }
  return uiAttribute('源码 {0}:{1} · {2}', quote.sourceRange.startLine, quote.sourceRange.startColumn, quote.text)
}
const words = (quote: ArtifactQuote) => annotationWords(quote) ?? sourceWords(quote) ?? (quote.kind === 'element' ? quote.label ?? quote.text : quote.text)
const fullTitle = (quote: ArtifactQuote): string => {
  const text = words(quote)
  return quote.file ? `${text} · ${quote.file}` : text
}

/** Mikka `artifact-quote.tsx` QuoteChip：输入框上方等待发送的一行引用，× 只移除引用。 */
export function ArtifactQuoteChip({ quote, onRemove }: { quote: ArtifactQuote; onRemove(): void }) {
  const text = words(quote)
  const shape = annotationShape(quote)
  return <div className="ln-artifact-quote-chip" data-slot="artifact-quote-chip" data-anchor={shape}>
    <Icon name={shape ? 'pin' : 'quote'} size={13}/>
    <span title={fullTitle(quote)}>{text}</span>
    <small>{uiAttribute('成果 v{0}', quote.version)}</small>
    <button type="button" aria-label={uiAttribute('移除成果引用')} title={uiAttribute('移除成果引用')} onClick={onRemove}><Icon name="close" size={12}/></button>
  </div>
}

/** Mikka `artifact-quote.tsx` QuoteLine：已发消息 bubble 顶部的引用行。`onOpen` 可选，用于回看当前成果原文。 */
export function ArtifactQuoteLine({ quote, icon = null as ReactNode | null, onOpen = null }: {
  quote: ArtifactQuote
  icon?: ReactNode | null
  /** 只有带源码位置、可回看的成果引用才传；无源码位置的旧文本引用不会画出入口。 */
  onOpen?: (() => void) | null
}) {
  const shape = annotationShape(quote)
  const wordsText = words(quote)
  const replayable = onOpen !== null && isArtifactSourceQuote(quote)
  return <div className="ln-artifact-quote-line" data-slot="artifact-quote" data-kind={quote.kind} data-anchor={shape}>
    {icon ?? <Icon name={shape ? 'pin' : 'quote'} size={13}/>}
    <span title={fullTitle(quote)}>{wordsText}</span>
    {replayable && <button type="button" aria-label={uiAttribute('回看原文')} title={uiAttribute('回看原文')} onClick={onOpen}>{uiAttribute('回看')}</button>}
  </div>
}
