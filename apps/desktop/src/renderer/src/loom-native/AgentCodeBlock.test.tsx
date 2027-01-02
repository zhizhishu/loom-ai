// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentCodeBlock, isPreviewableMarkup } from './AgentCodeBlock'
import { artifactHtmlFrameDocument } from './artifact-service'
import * as highlight from './code-highlight'

const toggle = '[data-testid="agent-code-preview-toggle"]'
let host: HTMLElement
let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
const textLines = () => Array.from(host.querySelectorAll('.ln-agent-code-line-text'), line => line.textContent)

describe('conversation code block', () => {
  it('keeps the SSR contract, escaped source, line numbers and immediate colours', () => {
    const html = renderToStaticMarkup(<AgentCodeBlock language="TS" code="const a = 1"/>)
    expect(html).toContain('class="ln-agent-code" data-language="ts" data-status="complete"')
    expect(html).toContain('const a = 1')
    expect(html).toContain('class="ln-tok-keyword">const</span>')
    expect(html).toContain('class="ln-agent-code-line-no" aria-hidden="true">1</span>')
    expect(html).toContain('aria-label="复制代码"')
    const markup = renderToStaticMarkup(<AgentCodeBlock language="html" code={'<script>alert(1)</script>'}/>)
    expect(markup).not.toContain('<script')
    expect(markup).not.toContain('<iframe')
    expect(markup).toContain('&lt;script')
  })

  it('preserves empty lines, tabs and long lines while writing without calling the parser', () => {
    const parse = vi.spyOn(highlight, 'highlightCodeAst')
    const code = `\nconst a = "&<>";\r\n\n\t${'x'.repeat(1000)}\n`
    act(() => root.render(<AgentCodeBlock language="ts" code={code} isStreaming/>))
    expect(host.querySelector('[aria-busy="true"] [role="log"][aria-live="polite"]')).not.toBeNull()
    expect(textLines()).toEqual(code.split('\n'))
    expect(host.querySelector('.ln-tok-string')?.textContent).toBe('"&<>"')
    expect(host.querySelectorAll('.ln-agent-code-line-text')[3].childElementCount).toBe(0)
    expect(parse).not.toHaveBeenCalled()
  })

  it('only folds above 120 lines and keeps a searchable tail until manual expansion', () => {
    const lines = Array.from({ length: 121 }, (_, i) => `const a = ${i}`)
    const render = (count: number) => act(() => root.render(<AgentCodeBlock isStreaming language="ts" code={lines.slice(0, count).join('\n')}/>))
    render(120)
    expect(host.querySelector('details')).toBeNull()
    expect(textLines()).toEqual(lines.slice(0, 120))
    render(121)
    const tail = host.querySelector('details')!
    expect(tail.open).toBe(false)
    expect(tail.querySelector('.ln-agent-code-line-text')?.textContent).toBe(lines.slice(60).join('\n'))
    const more = host.querySelector<HTMLButtonElement>('.ln-agent-code-head [aria-controls]')!
    expect(more.getAttribute('aria-controls')).toBe(tail.id)
    act(() => more.click())
    expect(tail.open).toBe(true)
    expect(textLines()).toEqual(lines)
    expect(tail.querySelector('.ln-tok-number')?.textContent).toBe('60')
  })

  it('discards a late parse after a new stream begins', async () => {
    let finish!: (rows: highlight.CodeLines) => void
    vi.spyOn(highlight, 'highlightCodeAst').mockReturnValue(new Promise(resolve => { finish = resolve }))
    act(() => root.render(<AgentCodeBlock language="js" code="old"/>))
    act(() => root.render(<AgentCodeBlock language="js" code="const current" isStreaming/>))
    await act(async () => finish([[{ text: 'old' }]]))
    expect(textLines()).toEqual(['const current'])
  })
})

describe('opt-in sandbox preview', () => {
  it.each([['html', '  '], ['html', '<!-- <p> -->'], ['html', '<a href="unfinished>'], ['svg', '<div/>'], ['xml', '<svg/>'], ['js', '<b/>']])(
    'does not offer %s / %s', (language, code) => {
      expect(isPreviewableMarkup(language, code)).toBe(false)
      expect(renderToStaticMarkup(<AgentCodeBlock language={language} code={code}/>)).not.toContain('agent-code-preview-toggle')
    })

  it.each([['HTML', '<!doctype html><p>Hello</p>'], ['htm', '<b>Inline</b>'], ['svg', '<svg viewBox="0 0 2 2"><path/></svg>']])(
    'switches %s in the existing isolated viewer and expands without reloading it', (language, code) => {
      vi.spyOn(highlight, 'highlightCodeAst').mockResolvedValue(null)
      act(() => root.render(<AgentCodeBlock language={language} code={code} isStreaming/>))
      expect(host.querySelector(toggle)).toBeNull()
      act(() => root.render(<AgentCodeBlock language={language} code={code}/>))
      const button = host.querySelector<HTMLButtonElement>(toggle)!
      expect(button.textContent).toBe('预览')
      expect(host.querySelector('iframe')).toBeNull()
      act(() => button.click())
      expect(button.textContent).toBe('代码')
      const frame = host.querySelector('iframe')!
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts')
      expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer')
      expect(frame.getAttribute('srcdoc')).toBe(artifactHtmlFrameDocument(code))
      expect(frame.closest('[data-compact="true"]')).not.toBeNull()
      act(() => host.querySelector<HTMLButtonElement>('.ln-agent-code-head [aria-expanded]')!.click())
      expect(host.querySelector('iframe')).toBe(frame)
      expect(frame.closest('[data-compact="false"]')).not.toBeNull()
      act(() => button.click())
      expect(host.querySelector('iframe')).toBeNull()
      expect(textLines()).toEqual([code])
      act(() => button.click())
      act(() => root.render(<AgentCodeBlock language="html" code="<p>another reply</p>"/>))
      expect(host.querySelector('iframe')).toBeNull()
    })
})
