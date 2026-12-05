import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentMermaid, MermaidSurface } from './AgentMermaid'
import {
  MERMAID_SVG_SANITIZE_CONFIG,
  beautifulDiagramOptions,
  loomThemeFrom,
  mermaidThemeFor,
  renderAgentMermaid,
  renderBeautifulAgentMermaid,
  sanitizeDiagramSvg,
  supportsBeautifulMermaid,
} from './agent-mermaid-render'

/**
 * Mikka `lib/agent-mermaid.ts`, `lib/agent-beautiful-mermaid.ts` and `components/agents/mermaid-surface.tsx`
 * (MIT, a7d2d4c8932a09993ccf1daa88065df73b000746).
 *
 * What runs for real in this file (node, no DOM): the upstream source guards, the real `beautiful-mermaid`
 * renderer, the real `parseMermaid` limits, DOMPurify's strict configuration, the fail-closed path with the real
 * `dompurify` package, the appearance mapping and the server-rendered conversation block.
 *
 * What is a labelled seam, and why:
 * - `dompurify` is replaced by an identity purifier wherever a diagram has to be *produced*, because DOMPurify
 *   needs a DOM that this environment does not have. The SVG those tests assert on is real renderer output.
 * - `mermaid` is replaced by a recorder to prove the fallback branch: that it is reached at all, and that it is
 *   configured with `securityLevel: 'strict'`, `htmlLabels: false` and the shell's theme.
 * - The post-mount states of `AgentMermaid` (SVG on screen, failure copy) cannot be reached through
 *   `renderToStaticMarkup`; what is asserted here is what SSR decides. Real browser rendering — including
 *   DOMPurify actually stripping a hostile SVG — remains a runner check.
 *
 * Every test mocks only what it needs and `afterEach` drops the module mocks again, so no test depends on running
 * after (or before) another one.
 */

afterEach(() => {
  vi.doUnmock('dompurify')
  vi.doUnmock('mermaid')
  vi.unstubAllGlobals()
  vi.resetModules()
})

const flowchart = 'flowchart TD\n  A[开始]-->B[结束]'
const mermaidFenceLikePartial = 'graph LR\n  A-->'

function useIdentityPurifier(): void {
  vi.doMock('dompurify', () => ({ default: { isSupported: true, sanitize: (svg: string) => svg } }))
}

describe('strict DOMPurify sanitisation', () => {
  it('carries exactly upstream’s SVG profile and forbidden lists', () => {
    expect(MERMAID_SVG_SANITIZE_CONFIG).toEqual({
      USE_PROFILES: { svg: true, svgFilters: true },
      FORBID_TAGS: ['foreignObject', 'script', 'iframe', 'image', 'a', 'use', 'animate', 'set', 'animateTransform'],
      FORBID_ATTR: ['href', 'xlink:href'],
    })
  })

  it('fails closed with the real package where no DOM exists', async () => {
    const { default: DOMPurify } = await import('dompurify')
    const hostile = '<svg xmlns="http://www.w3.org/2000/svg"><rect onload="alert(1)"/><foreignObject><body/></foreignObject></svg>'
    // Without a DOM DOMPurify reports isSupported false; the raw SVG must not pass as if it were purified.
    expect(sanitizeDiagramSvg(hostile, DOMPurify)).toBeNull()
    expect(sanitizeDiagramSvg('<svg/>', { isSupported: false, sanitize: () => '<svg/>' })).toBeNull()
    expect(sanitizeDiagramSvg('<svg/>', undefined)).toBeNull()
    expect(sanitizeDiagramSvg('<svg/>', { isSupported: true, sanitize: () => '   ' })).toBeNull()
  })

  it('rejects a diagram whose sanitized output is unusable', async () => {
    vi.doMock('dompurify', () => ({ default: { isSupported: false, sanitize: () => '<svg/>' } }))
    const initialize = vi.fn((_config: Record<string, unknown>) => undefined)
    const render = vi.fn(async (_id: string, _source: string) => ({ svg: '<svg data-mermaid="fallback"/>' }))
    vi.doMock('mermaid', () => ({ default: { initialize, render } }))
    vi.stubGlobal('document', { getElementById: () => null })
    // Both renderers are purified the same way, so which sanitizer report surfaces is not the contract: the
    // contract is that mermaid was asked to draw and nothing was returned.
    await expect(renderAgentMermaid('purifier-missing', 'pie\n  "苹果" : 40', 'day')).rejects.toThrow()
    expect(render).toHaveBeenCalledTimes(1)
  })

  it('rejects when the renderer itself fails', async () => {
    useIdentityPurifier()
    const initialize = vi.fn((_config: Record<string, unknown>) => undefined)
    const render = vi.fn(async (_id: string, _source: string): Promise<{ svg: string }> => { throw new Error('Parse error on line 2') })
    vi.doMock('mermaid', () => ({ default: { initialize, render } }))
    vi.stubGlobal('document', { getElementById: () => null })
    await expect(renderAgentMermaid('bad-diagram', 'pie\n  "苹果" :', 'day')).rejects.toThrow('Parse error on line 2')
    expect(render).toHaveBeenCalledTimes(1)
  })

  it('applies the sanitizer before anything is returned', async () => {
    const seen: string[] = []
    vi.doMock('dompurify', () => ({
      default: { isSupported: true, sanitize: (svg: string) => { seen.push(svg); return '<svg data-purified="1"/>' } },
    }))
    await expect(renderAgentMermaid('purified', flowchart, 'day')).resolves.toBe('<svg data-purified="1"/>')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('<svg')
  })
})

describe('Mermaid source guards', () => {
  it('rejects an oversized diagram before any renderer runs', async () => {
    await expect(renderAgentMermaid('big', `flowchart TD\n  A["${'x'.repeat(20001)}"]`, 'day'))
      .rejects.toThrow('图表过大或包含不允许的配置。')
  })

  it('rejects an init directive and a front-matter config block', async () => {
    await expect(renderAgentMermaid('init', '%%{init: {"securityLevel": "loose"}}%%\nflowchart TD\n  A-->B', 'day'))
      .rejects.toThrow('图表过大或包含不允许的配置。')
    await expect(renderAgentMermaid('front-matter', '---\ntitle: 图\n---\nflowchart TD\n  A-->B', 'day'))
      .rejects.toThrow('图表过大或包含不允许的配置。')
    await expect(renderBeautifulAgentMermaid('front-matter', '---\ntitle: 图\n---\nflowchart TD\n  A-->B'))
      .rejects.toThrow('图表过大或包含不允许的配置。')
  })

  it('rejects styles that reference outside resources, including a reply’s own classDef', async () => {
    await expect(renderBeautifulAgentMermaid('resources', 'flowchart TD\n  A-->B\n  classDef focus fill:url(https://example.test/x.svg)'))
      .rejects.toThrow('图表样式包含不允许的资源。')
    await expect(renderBeautifulAgentMermaid('resources', 'flowchart TD\n  A-->B\n  classDef focus fill:javascript:alert(1)'))
      .rejects.toThrow('图表样式包含不允许的资源。')
    await expect(renderBeautifulAgentMermaid('resources', 'flowchart TD\n  A-->B\n  style A @import url(x.css)'))
      .rejects.toThrow('图表样式包含不允许的资源。')
  })

  it('rejects a diagram past the line budget', async () => {
    const long = `flowchart TD\n${Array.from({ length: 401 }, () => '  A-->B').join('\n')}`
    await expect(renderBeautifulAgentMermaid('long', long)).rejects.toThrow('图表过大或包含不允许的配置。')
  })

  it('rejects a diagram with too many nodes or edges', async () => {
    const wide = ['flowchart TD', ...Array.from({ length: 205 }, (_, index) => `  N${index}-->N${index + 1}`)].join('\n')
    await expect(renderBeautifulAgentMermaid('wide', wide)).rejects.toThrow('图表节点或连线过多。')
  })
})

describe('the preferred renderer', () => {
  it('claims the families beautiful-mermaid draws', () => {
    for (const source of ['flowchart TD\n  A-->B', 'graph LR\n  A-->B', 'stateDiagram-v2\n  A-->B', 'sequenceDiagram\n  A->>B: hi', 'classDiagram\n  A --> B', 'erDiagram\n  A ||--o{ B : has', 'xychart-beta\n  bar [1,2]']) {
      expect(supportsBeautifulMermaid(source)).toBe(true)
    }
    expect(supportsBeautifulMermaid('pie\n  "苹果" : 40')).toBe(false)
    expect(supportsBeautifulMermaid('gantt\n  title 计划')).toBe(false)
    // Upstream strips `%%` comments before it looks at the diagram family.
    expect(supportsBeautifulMermaid('%% 说明\nflowchart TD\n  A-->B')).toBe(true)
  })

  it('renders a real flowchart SVG with isolated ids', async () => {
    useIdentityPurifier()
    const svg = await renderAgentMermaid('iso', flowchart, 'day')
    expect(svg).toContain('<svg')
    expect(svg).toContain('id="agentbeautifuliso')
    expect(svg).toContain('开始')
    expect(svg).not.toContain('<script')
  })

  it('never emits scriptable markup for a hostile label', async () => {
    useIdentityPurifier()
    const svg = await renderAgentMermaid('hostile', 'flowchart TD\n  A["<script>alert(1)</script>"]-->B', 'day')
      .catch(() => null)
    // A renderer that escapes the label and one that refuses to draw it are both acceptable; script is not.
    if (svg !== null) {
      expect(svg).not.toContain('<script')
      expect(svg).not.toContain('javascript:')
      expect(svg).not.toContain('<foreignObject')
      expect(svg).not.toMatch(/\son[a-z]+\s*=/i)
    }
  })
})

describe('the strict Mermaid fallback', () => {
  it('is reached for a family the preferred renderer does not claim', async () => {
    useIdentityPurifier()
    const initialize = vi.fn((_config: Record<string, unknown>) => undefined)
    const render = vi.fn(async (_id: string, _source: string) => ({ svg: '<svg data-mermaid="fallback"/>' }))
    vi.doMock('mermaid', () => ({ default: { initialize, render } }))
    vi.stubGlobal('document', { getElementById: () => null })
    const pie = 'pie\n  "苹果" : 40\n  "梨" : 60'

    await expect(renderAgentMermaid('fallback', pie, 'night')).resolves.toBe('<svg data-mermaid="fallback"/>')
    expect(initialize).toHaveBeenCalledTimes(1)
    const config = initialize.mock.calls[0][0]
    expect(config).toMatchObject({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'dark',
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      maxTextSize: 20000,
      maxEdges: 200,
      suppressErrorRendering: true,
    })
    expect(config.secure).toEqual(['securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'htmlLabels', 'theme'])
    expect(render.mock.calls[0][0]).toMatch(/^agentmermaidfallback\d+$/)
    expect(render.mock.calls[0][1]).toBe(pie)
  })

  it('takes over when the preferred renderer cannot draw a valid diagram', async () => {
    useIdentityPurifier()
    const initialize = vi.fn((_config: Record<string, unknown>) => undefined)
    const render = vi.fn(async (_id: string, _source: string) => ({ svg: '<svg data-mermaid="fallback"/>' }))
    vi.doMock('mermaid', () => ({ default: { initialize, render } }))
    vi.stubGlobal('document', { getElementById: () => null })
    // A flowchart the preferred renderer refuses (node/edge budget), still valid Mermaid syntax.
    const wide = ['flowchart TD', ...Array.from({ length: 205 }, (_, index) => `  N${index}-->N${index + 1}`)].join('\n')

    await expect(renderAgentMermaid('fallthrough', wide, 'day')).resolves.toBe('<svg data-mermaid="fallback"/>')
    expect(initialize.mock.calls[0][0].theme).toBe('default')
  })
})

describe('appearance', () => {
  it('reads the shell’s data-theme and falls back to the document attribute', () => {
    expect(loomThemeFrom('night', 'day')).toBe('night')
    expect(loomThemeFrom('day', 'night')).toBe('day')
    expect(loomThemeFrom(null, 'night')).toBe('night')
    expect(loomThemeFrom(undefined, undefined)).toBe('day')
    expect(loomThemeFrom('horizon', 'night')).toBe('day')
  })

  it('maps the LOOM appearance onto the theme Mermaid bakes in', () => {
    expect(mermaidThemeFor('day')).toBe('default')
    expect(mermaidThemeFor('night')).toBe('dark')
  })

  it('colours the diagram from scoped LOOM tokens, so day and night swap without a re-render', async () => {
    expect(beautifulDiagramOptions).toMatchObject({
      bg: 'var(--diagram-bg)',
      fg: 'var(--diagram-fg)',
      accent: 'var(--diagram-accent)',
      muted: 'var(--diagram-muted)',
      line: 'var(--diagram-line)',
      surface: 'var(--diagram-surface)',
      border: 'var(--diagram-border)',
      font: 'system-ui',
      padding: 24,
      nodeSpacing: 36,
      layerSpacing: 56,
      transparent: true,
    })
    useIdentityPurifier()
    const day = await renderAgentMermaid('cards', flowchart, 'day')
    const night = await renderAgentMermaid('cards', flowchart, 'night')
    // The preferred renderer paints from CSS tokens, so the two appearances differ only in the per-render ids.
    const withoutIds = (svg: string): string => svg.replace(/agentbeautifulcards\d+/g, 'agentbeautifulcards#')
    expect(day).toContain('<svg')
    expect(withoutIds(night)).toBe(withoutIds(day))
  })
})

describe('the conversation block', () => {
  it('shows the streaming state with the partial source and no diagram yet', () => {
    const html = renderToStaticMarkup(createElement(AgentMermaid, { source: mermaidFenceLikePartial, isStreaming: true }))
    expect(html).toContain('aria-busy="true"')
    expect(html).toContain('图表生成中，完成后显示预览。')
    expect(html).toContain('graph LR')
    expect(html).not.toContain('data-agent-mermaid')
    expect(html).not.toContain('图表解析失败')
  })

  it('shows the render state on first paint, not the failure copy and not raw SVG', () => {
    const html = renderToStaticMarkup(createElement(AgentMermaid, { source: flowchart }))
    expect(html).toContain('ln-agent-mermaid')
    expect(html).toContain('正在渲染图表…')
    expect(html).toContain('flowchart TD')
    expect(html).not.toContain('图表解析失败')
    expect(html).not.toContain('data-agent-mermaid')
    expect(html).not.toContain('aria-busy')
  })

  it('draws the surface with the source disclosure and its copy action', async () => {
    useIdentityPurifier()
    const svg = await renderAgentMermaid('surface', flowchart, 'day')
    const html = renderToStaticMarkup(createElement(MermaidSurface, { svg, source: flowchart }))
    expect(html).toContain('data-agent-mermaid')
    expect(html).toContain('<svg')
    expect(html).toContain('aria-label="Mermaid 图表"')
    expect(html).toContain('<details')
    expect(html).toContain('查看图表源码')
    expect(html).toContain('aria-label="复制代码"')
    expect(html).toContain('flowchart TD')
    expect(html).not.toContain('<script')
  })
})
