/**
 * Counterpart of Mikka `lib/agent-mermaid.ts` + `lib/agent-beautiful-mermaid.ts`
 * (MIT, a7d2d4c8932a09993ccf1daa88065df73b000746).
 *
 * Reused as upstream wrote it — `beautiful-mermaid` renders first, strict Mermaid is the fallback, DOMPurify
 * sanitises whichever SVG comes out:
 * - `supportsBeautifulMermaid` (agent-beautiful-mermaid.ts:3-6) is byte-identical.
 * - The source guards (agent-beautiful-mermaid.ts:15-25, agent-mermaid.ts:8-10), the semantic `classDef`s
 *   (:8-12), the option object (:26-31), the id/marker/`<style>` isolation (:32-44), the branded result type and
 *   the serialised queue (agent-mermaid.ts:1-5, 11-12, 45-47), the DOMPurify configuration (:14-18), the
 *   beautiful-then-mermaid fall-through (:19-25) and `mermaid.initialize` (:27-37) are copied verbatim.
 * - `securityLevel: 'strict'` and `htmlLabels: false` (global and flowchart) are upstream's, and the `secure`
 *   list keeps a reply's `%%{init}%%` directive from reopening either.
 *
 * Adaptations, all forced by LOOM's tree rather than by preference:
 * - Upstream keeps the preferred renderer in a second module; LOOM's single render module holds both, so the
 *   library is imported lazily here instead (still lazy: a reply without a diagram never loads it) and the
 *   renderer is awaited.
 * - Upstream names Mikka's tokens (`--card`, `--foreground`, `--label-blue`, `--diagram-line`, …). LOOM has no
 *   such tokens, so every colour is a scoped `--diagram-*` token owned by `agent-mermaid.css`. That keeps the
 *   diagram variable-driven: the light/dark swap is a CSS variable change, not a re-render.
 * - `sanitizeDiagramSvg` fails closed. Upstream casts DOMPurify's result unconditionally; a process without a
 *   DOM has no DOMPurify, and that must not become "inject `undefined`" or "inject the raw SVG".
 * - SWR's cache and key-based de-duplication are not reproduced: they are React data-fetching behaviour, not
 *   rendering. Only upstream's queue — which exists because `mermaid.initialize` is global — is kept.
 *
 * The `Error` messages below are upstream's own guard text. They are internal: nothing here is ever shown to the
 * user, and the surface reports through `UiText` instead.
 */

declare const sanitizedMermaidSvg: unique symbol

/** Only `sanitizeDiagramSvg` can mint one, so only a purified SVG can reach the DOM. */
export type SanitizedMermaidSvg = string & { readonly [sanitizedMermaidSvg]: true }

/** LOOM's appearance values (`.ln-app[data-theme]`); Mikka reads `next-themes`' `resolvedTheme` instead. */
export type LoomTheme = 'day' | 'night'

let renderQueue: Promise<unknown> = Promise.resolve()
let renderSequence = 0

export function supportsBeautifulMermaid(source: string): boolean {
  const withoutComments = source.replace(/^\s*%%[^\n]*(?:\n|$)/gm, '').trimStart()
  return /^(?:(?:flowchart|graph)\s|stateDiagram(?:-v2)?\b|sequenceDiagram\b|classDiagram\b|erDiagram\b|xychart(?:-beta)?\b)/.test(withoutComments)
}

const semanticClasses = [
  'classDef focus fill:var(--diagram-focus-fill),stroke:var(--diagram-accent),stroke-width:1.5px,color:var(--diagram-fg)',
  'classDef success fill:var(--diagram-success-fill),stroke:var(--diagram-success),color:var(--diagram-fg)',
  'classDef warning fill:var(--diagram-warning-fill),stroke:var(--diagram-warning),color:var(--diagram-fg)',
].join('\n')

/** Upstream agent-beautiful-mermaid.ts:26-31, with the seven colours pointed at LOOM's scoped tokens. */
export const beautifulDiagramOptions = {
  bg: 'var(--diagram-bg)', fg: 'var(--diagram-fg)',
  accent: 'var(--diagram-accent)', muted: 'var(--diagram-muted)',
  line: 'var(--diagram-line)', surface: 'var(--diagram-surface)', border: 'var(--diagram-border)',
  font: 'system-ui', padding: 24, nodeSpacing: 36, layerSpacing: 56, transparent: true,
}

export type MermaidSvgSanitizeConfig = {
  readonly USE_PROFILES: { svg: boolean; svgFilters: boolean }
  readonly FORBID_TAGS: string[]
  readonly FORBID_ATTR: string[]
}

/** Upstream agent-mermaid.ts:14-18, verbatim: the SVG profile plus the tags and attributes mermaid never needs. */
export const MERMAID_SVG_SANITIZE_CONFIG: MermaidSvgSanitizeConfig = {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS: ['foreignObject', 'script', 'iframe', 'image', 'a', 'use', 'animate', 'set', 'animateTransform'],
  FORBID_ATTR: ['href', 'xlink:href'],
}

export type MermaidSvgPurifier = {
  readonly isSupported?: boolean
  sanitize(svg: string, config: MermaidSvgSanitizeConfig): string
}

/**
 * DOMPurify with upstream's strict configuration, and nothing else: the sanitised string or `null`.
 * `null` means "no purification available here", which the caller must treat as a failure rather than as an
 * excuse to render the raw document.
 */
export function sanitizeDiagramSvg(svg: string, purify: MermaidSvgPurifier | undefined): SanitizedMermaidSvg | null {
  if (!purify || purify.isSupported === false || typeof purify.sanitize !== 'function') return null
  try {
    const clean = purify.sanitize(svg, MERMAID_SVG_SANITIZE_CONFIG)
    return typeof clean === 'string' && clean.trim() !== '' ? clean as SanitizedMermaidSvg : null
  } catch {
    return null
  }
}

/** The theme Mermaid bakes into its own SVG; the preferred renderer reads the CSS tokens instead. */
export function mermaidThemeFor(theme: LoomTheme): 'dark' | 'default' {
  return theme === 'night' ? 'dark' : 'default'
}

/** `.ln-app[data-theme]` decides the native tree's appearance; the document attribute is only the fallback. */
export function loomThemeFrom(appTheme: string | null | undefined, documentTheme?: string | null): LoomTheme {
  return (appTheme ?? documentTheme) === 'night' ? 'night' : 'day'
}

/** Upstream agent-beautiful-mermaid.ts:14-45. Throws where upstream throws; the caller falls through to Mermaid. */
export async function renderBeautifulAgentMermaid(id: string, source: string): Promise<string> {
  if (source.length > 20000 || /%%\s*\{|^\s*---/.test(source) || source.split('\n').length > 400) {
    throw new Error('图表过大或包含不允许的配置。')
  }
  if (/^\s*(?:classDef|style|linkStyle)\s.*(?:url\s*\(|@import|expression\s*\(|javascript:|\\)/im.test(source)) {
    throw new Error('图表样式包含不允许的资源。')
  }
  const { parseMermaid, renderMermaidSVG } = await import('beautiful-mermaid')
  const isFlowchart = /^(?:flowchart|graph)\s/m.test(source.trimStart())
  if (isFlowchart || /^stateDiagram/m.test(source.trimStart())) {
    const graph = parseMermaid(source)
    if (graph.nodes.size > 200 || graph.edges.length > 200) throw new Error('图表节点或连线过多。')
  }
  const svg = renderMermaidSVG(isFlowchart ? `${source}\n${semanticClasses}` : source, beautifulDiagramOptions)
  const prefix = `agentbeautiful${id.replace(/[^a-zA-Z0-9]/g, '')}`
  // The renderer emits document-global CSS and shared marker IDs; isolate each reply and keep fonts local.
  return svg.replace(/<svg\b/, `<svg id="${prefix}"`)
    .replace(/\sid="([^"]+)"/g, (attribute, value: string) => value === prefix ? attribute : ` id="${prefix}-${value}"`)
    .replace(/url\(#([^)]+)\)/g, `url(#${prefix}-$1)`)
    .replace(/<style>([\s\S]*?)<\/style>/g, (_, css: string) => {
      const scoped = css.replace(/@import\s+url\([^)]*\)\s*;/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/([^{}]+)\{/g, (_, selectors: string) => `${selectors.trim().split(',').map(selector => {
          const trimmed = selector.trim()
          return trimmed === 'svg' ? `#${prefix}` : `#${prefix} ${trimmed}`
        }).join(', ')} {`)
      return `<style>${scoped}</style>`
    })
}

/** Upstream agent-mermaid.ts:7-48. Rejects on a guard violation or a real render/sanitise failure. */
export function renderAgentMermaid(id: string, source: string, theme: LoomTheme): Promise<SanitizedMermaidSvg> {
  if (source.length > 20000 || /%%\s*\{|^\s*---/.test(source)) {
    return Promise.reject(new Error('图表过大或包含不允许的配置。'))
  }
  // Mermaid configuration is global; serialize configuration and rendering across replies.
  const result = renderQueue.catch(() => undefined).then(async () => {
    const { default: DOMPurify } = await import('dompurify')
    const sanitize = (svg: string): SanitizedMermaidSvg => {
      const clean = sanitizeDiagramSvg(svg, DOMPurify)
      // Fail closed: without a DOM there is no DOMPurify, and an unpurified diagram never reaches the page.
      if (clean === null) throw new Error('图表 SVG 未通过净化。')
      return clean
    }
    if (supportsBeautifulMermaid(source)) {
      try {
        return sanitize(await renderBeautifulAgentMermaid(`${id}${++renderSequence}`, source))
      } catch {
        // Valid Mermaid syntax not supported by the preferred renderer still uses strict Mermaid.
      }
    }
    const { default: mermaid } = await import('mermaid')
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: mermaidThemeFor(theme),
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      maxTextSize: 20000,
      maxEdges: 200,
      suppressErrorRendering: true,
      secure: ['securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'htmlLabels', 'theme'],
    })
    const renderId = `agentmermaid${id}${++renderSequence}`
    try {
      const { svg } = await mermaid.render(renderId, source)
      return sanitize(svg)
    } finally {
      // Guarded so a process without a DOM reports the render/sanitise error it started with, not a DOM error.
      if (typeof document !== 'undefined') document.getElementById(`d${renderId}`)?.remove()
    }
  })
  renderQueue = result
  return result
}
