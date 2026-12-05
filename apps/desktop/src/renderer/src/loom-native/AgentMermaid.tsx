import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import { useUiText } from '../interface-language'
import { AgentCodeBlock } from './AgentCodeBlock'
import { loomThemeFrom, renderAgentMermaid, type LoomTheme, type SanitizedMermaidSvg } from './agent-mermaid-render'
import './agent-mermaid.css'

export type AgentMermaidProps = {
  source: string
  isStreaming?: boolean
}

/**
 * Counterpart of Mikka `components/workspace/agent-mermaid.tsx`
 * (MIT, a7d2d4c8932a09993ccf1daa88065df73b000746), with `MermaidSurface` from
 * `components/agents/mermaid-surface.tsx` below it: LOOM's whitelist for this round is one component file.
 *
 * Reuse: a reply that carries a diagram renders the purified SVG; every other state keeps the source block plus
 * one status line, which is upstream's own shape. A guard violation, an unparsable diagram or an unavailable
 * renderer is a failure; anything else is still "being drawn".
 *
 * Adaptations, all because the upstream data layer is Next.js-shaped:
 * - `useSWR` (agent-mermaid.tsx:4, 14-16) has no LOOM counterpart, so the render runs in an effect and only
 *   after the reply stops streaming. Upstream's cache and de-duplication are not reproduced; the queue inside
 *   `renderAgentMermaid` still serialises Mermaid's global configuration.
 * - `next-themes`' `useTheme` (agent-mermaid.tsx:5, 12-13) has no LOOM counterpart and the conversation tree
 *   carries no theme prop (AgentMarkdown passes only `source`/`isStreaming`), so the appearance is read from
 *   the DOM: the nearest `.ln-app[data-theme]` owns the native tree's colours, with the document attribute as
 *   the fallback. A `MutationObserver` keeps it live, so switching day/night redraws without a reload.
 * - `Collapsible`/`Button`/`CodeBlock` (mermaid-surface.tsx:3-5, 12) are Radix and Mikka-only. The disclosure
 *   is a native `<details>`, which is already how LOOM folds secondary content, and the source block is
 *   `AgentCodeBlock` — the port of the same `CodeBlock`, copy action included.
 * - Copy is upstream's: the source region *is* the code block, so its existing copy button is the copy action.
 * - The status copy is upstream's three lines. The failure line reads 「图表解析失败，已保留源码。」 instead of the
 *   old "temporarily cannot render" sentence: after this round the block is no longer a permanent shell, so the only
 *   reason to show it is a diagram that really could not be parsed or drawn.
 */
export function AgentMermaid({ source, isStreaming = false }: AgentMermaidProps) {
  const t = useUiText()
  const theme = useLoomDiagramTheme()
  const id = useId().replace(/[^a-zA-Z0-9]/g, '')
  const [diagram, setDiagram] = useState<{ svg: SanitizedMermaidSvg } | { failed: true } | null>(null)

  useEffect(() => {
    if (isStreaming) {
      setDiagram(null)
      return
    }
    let alive = true
    setDiagram(null)
    renderAgentMermaid(id, source, theme).then(
      svg => { if (alive) setDiagram({ svg }) },
      () => { if (alive) setDiagram({ failed: true }) }
    )
    return () => { alive = false }
  }, [id, source, theme, isStreaming])

  if (diagram !== null && 'svg' in diagram && !isStreaming) return <MermaidSurface svg={diagram.svg} source={source}/>

  return <div className="ln-agent-mermaid" aria-busy={isStreaming || undefined}>
    <p role="status" className="ln-mermaid-status">{isStreaming
      ? t('图表生成中，完成后显示预览。')
      : diagram !== null && 'failed' in diagram
        ? t('图表解析失败，已保留源码。')
        : t('正在渲染图表…')}</p>
    <AgentCodeBlock code={source} language="text" isStreaming={isStreaming}/>
  </div>
}

/** Mikka `components/agents/mermaid-surface.tsx:8-14`, with the figure's Tailwind classes moved to CSS. */
export function MermaidSurface({ svg, source }: { svg: SanitizedMermaidSvg; source: string }) {
  const t = useUiText()
  return <figure aria-label={t('Mermaid 图表')} className="ln-agent-mermaid-surface" tabIndex={0}>
    <div data-agent-mermaid className="ln-mermaid-canvas" dangerouslySetInnerHTML={{ __html: svg }}/>
    <figcaption className="ln-sr-only">{t('Mermaid 图表')}</figcaption>
    <details className="ln-mermaid-source">
      <summary>{t('查看图表源码')}</summary>
      <AgentCodeBlock code={source} language="text"/>
    </details>
  </figure>
}

function subscribeLoomTheme(listener: () => void): () => void {
  const observer = new MutationObserver(listener)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  const shell = document.querySelector('.ln-app')
  if (shell) observer.observe(shell, { attributes: true, attributeFilter: ['data-theme'] })
  return () => { observer.disconnect() }
}

function loomTheme(): LoomTheme {
  if (typeof document === 'undefined') return 'day'
  return loomThemeFrom(
    document.querySelector('.ln-app')?.getAttribute('data-theme'),
    document.documentElement.dataset.theme
  )
}

/** The native tree's day/night value, live: Mikka gets this from `next-themes`, LOOM from the shell attribute. */
function useLoomDiagramTheme(): LoomTheme {
  return useSyncExternalStore(subscribeLoomTheme, loomTheme, () => 'day')
}
