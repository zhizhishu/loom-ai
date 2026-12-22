// @vitest-environment happy-dom
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { ArtifactPdfPreview, findPdfPages } from './ArtifactPdfPreview'
import { ArtifactPptxPreview } from './ArtifactPptxPreview'
import { HtmlSandboxViewer } from './HtmlSandboxViewer'
import { ARTIFACT_HTML_FRAME_CSP } from './artifact-service'

const { openPdf } = vi.hoisted(() => ({ openPdf: vi.fn() }))
vi.mock('./artifact-pdf', async real => ({ ...(await real<typeof import('./artifact-pdf')>()), openArtifactPdf: openPdf }))
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const demoBytes = new Uint8Array([1, 2, 3])
const labels = ['needle first', 'no result', 'needle again, NEEDLE here']
function makeDoc(lines = labels) {
  const cleanup = vi.fn(), render = vi.fn(() => ({ cancel: vi.fn(), promise: Promise.resolve() }))
  const getPage = vi.fn(async (n: number) => ({
    cleanup, getViewport: ({scale}: {scale: number}) => ({width: 100 * scale, height: 140 * scale}),
    getTextContent: async () => ({ items: [{ str: lines[n - 1], hasEOL: false }] }), render
  }))
  return { proxy: {numPages: lines.length, getPage} as unknown as PDFDocumentProxy, getPage, render, cleanup }
}
let root: Root, element: HTMLDivElement, doc: ReturnType<typeof makeDoc>, destroy: ReturnType<typeof vi.fn>
beforeEach(() => {
  element = document.createElement('div'); document.body.append(element); root = createRoot(element)
  doc = makeDoc(); destroy = vi.fn(async () => {})
  openPdf.mockReset().mockResolvedValue({ document: doc.proxy, destroy })
})
afterEach(() => {
  act(() => root.unmount()); element.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks()
})
const mount = async (jsx: React.JSX.Element) => { await act(async () => { root.render(jsx) }) }
const button = (text: string) => Array.from(element.querySelectorAll('button')).find(b => b.textContent === text || b.getAttribute('aria-label') === text)!
const click = async (label: string) => { await act(async () => { button(label).click() }) }
const field = (label: string) => element.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
const enter = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', {bubbles: true}))
  })
}
const key = async (node: Element, value: string) => {
  await act(async () => { node.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true })) })
}
describe('Wave15 document reader', () => {
  it('turns pages, commits or rejects a page draft and changes scale/mode', async () => {
    await mount(<ArtifactPdfPreview bytes={demoBytes} fileName="converted.docx"/>)
    expect(element.querySelectorAll('[data-page]')).toHaveLength(1)
    await click('下一页')
    expect(field('页码').value).toBe('2')
    await enter(field('页码'), '99'); await key(field('页码'), 'Enter')
    expect(field('页码').value).toBe('2')
    await enter(field('页码'), '3'); await key(field('页码'), 'Enter')
    expect(element.querySelector('[data-page="3"]')).not.toBeNull()
    await click('适合整页'); expect(button('适合整页').getAttribute('aria-pressed')).toBe('true')
    await click('放大'); expect(element.textContent).toContain('125%')
    await click('连续滚动'); expect(element.querySelectorAll('[data-page]')).toHaveLength(3)
    await click('单页翻页'); expect(element.querySelectorAll('[data-page]')).toHaveLength(1)
  })
  it('finds every occurrence across pages, shows context, wraps and discards results on change of bytes', async () => {
    await mount(<ArtifactPdfPreview bytes={demoBytes} fileName="example.pdf"/>)
    await enter(field('文档内搜索'), 'needle')
    await act(async () => { await new Promise(done => setTimeout(done, 240)) })
    expect(element.querySelector('output')?.textContent).toBe('1 / 3')
    expect(element.querySelector('mark')?.textContent).toBe('needle')
    await click('下一个匹配'); expect(field('页码').value).toBe('3')
    await click('下一个匹配'); expect(element.querySelector('mark')?.textContent).toBe('NEEDLE')
    await click('下一个匹配'); expect(field('页码').value).toBe('1')
    await click('上一个匹配'); expect(element.querySelector('output')?.textContent).toBe('3 / 3')
    await mount(<ArtifactPdfPreview bytes={new Uint8Array([4])} fileName="example.pdf"/>)
    expect(destroy).toHaveBeenCalledOnce()
    expect(field('文档内搜索').value).toBe('')
    expect(element.querySelector('mark')).toBeNull()
  })
  it('indexes text from an actual two-page PDF file without drawing a canvas', async () => {
    const { PDFDocument, StandardFonts } = await import('pdf-lib')
    const pdf = await PDFDocument.create()
    const font = await pdf.embedFont(StandardFonts.Helvetica)
    for (const line of ['First offline sheet.', 'Second sheet, second SHEET.']) {
      pdf.addPage([320, 200]).drawText(line, { font, x: 16, y: 140, size: 13 })
    }
    const bytes = await pdf.save()
    const parser = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const old = parser.GlobalWorkerOptions.workerSrc
    parser.GlobalWorkerOptions.workerSrc = pathToFileURL(createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.worker.mjs')).href
    const job = parser.getDocument({ data: bytes, useSystemFonts: true })
    try {
      const result = await findPdfPages(await job.promise, 'sheet', () => false)
      expect(result).toEqual({pages:[{page:1,count:1},{page:2,count:2}], total:3, skipped:0})
    } finally { await job.destroy(); parser.GlobalWorkerOptions.workerSrc = old }
  })
  it('reports unsearchable pages honestly, matches punctuation literally and cancels sequential work', async () => {
    const d = makeDoc(['a.b axb a.b', '', 'A.B'])
    d.getPage.mockRejectedValueOnce(new Error('unreadable'))
    const found = await findPdfPages(d.proxy, 'a.b', () => false)
    expect(found).toEqual({pages: [{page: 3,count: 1}], total: 1, skipped: 1})
    const cancelled = await findPdfPages(d.proxy, 'a.b', () => d.getPage.mock.calls.length > 3)
    expect(cancelled.total).toBe(0)
    expect(d.getPage).toHaveBeenCalledTimes(4)
    expect(d.render).not.toHaveBeenCalled()
  })
  it('zeros the previous canvas when the observer reports an offscreen transition and releases the observer at teardown', async () => {
    let notify!: IntersectionObserverCallback
    const disconnect = vi.fn()
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb: IntersectionObserverCallback) { notify = cb }
      observe() {} disconnect() { disconnect() }
    })
    await mount(<ArtifactPdfPreview bytes={demoBytes} fileName="example.pdf" initialMode="scroll"/>)
    const first = element.querySelector<HTMLElement>('[data-page="1"]')!
    const bitmap = first.querySelector('canvas')!
    const intersect = async (value: boolean) => {
      await act(async () => { notify([{ target:first, isIntersecting:value } as unknown as IntersectionObserverEntry], {} as IntersectionObserver) })
    }
    expect(bitmap.width).toBe(0); expect(bitmap.height).toBe(0)
    await intersect(true); expect(bitmap.width).toBeGreaterThan(0)
    await intersect(false); expect(bitmap.width).toBe(0); expect(bitmap.height).toBe(0)
    await mount(<div/>)
    expect(disconnect).toHaveBeenCalled()
  })
  it('retries a failed document using the same original bytes', async () => {
    openPdf.mockRejectedValueOnce(new Error('InvalidPDFException'))
    await mount(<ArtifactPdfPreview bytes={demoBytes} fileName="retry.pdf"/>)
    expect(element.querySelector('[role=alert]')).not.toBeNull()
    await click('重试')
    expect(openPdf).toHaveBeenLastCalledWith(demoBytes)
    expect(field('页码').value).toBe('1')
  })
})
describe('Wave15 embedded viewers', () => {
  const deck = {status:'ready' as const, error:null, missingDependency:null, slides: [
    {label:'Intro',hidden:false,jpegBase64:'AA=='}, {label:'Notes',hidden:true,jpegBase64:null}, {label:'End',hidden:false,jpegBase64:'AA=='}
  ]}
  it('navigates within the focused deck, selects overview pages, and exits the fullscreen fallback', async () => {
    await mount(<ArtifactPptxPreview preview={deck} fileName="talk.pptx"/>)
    const stage = element.querySelector('.ln-slide-reader')!
    // The fallback is intentional when the embedder rejects the native request.
    Object.defineProperty(stage,'requestFullscreen',{ value: () => Promise.reject(new Error('not available')) })
    await key(stage,'ArrowRight'); expect(element.querySelector('.ln-slide-stage')?.getAttribute('data-hidden')).toBe('true')
    await key(stage,' '); expect(button('下一页').disabled).toBe(true)
    await click('全部纵览'); await click('第 1 / 3 页'); expect(button('上一页').disabled).toBe(true)
    await click('全屏放映'); expect(stage.getAttribute('data-full')).toBe('true')
    await key(stage,'Escape'); expect(stage.getAttribute('data-full')).toBe('false')
    const expand = vi.fn()
    await mount(<ArtifactPptxPreview preview={deck} fileName="compact.pptx" compact onRequestExpand={expand}/>)
    await click('展开'); expect(expand).toHaveBeenCalledOnce()
    expect(element.querySelector('.ln-slide-strip')).toBeNull()
  })
  it('switches an embedded HTML file from its preview to untouched source and back', async () => {
    // happy-dom 15 cannot mount a srcdoc iframe; use an inert element only for this
    // interaction. The next test checks the actual iframe and policy in SSR markup.
    const create = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation(((name: string, options?: ElementCreationOptions) =>
      create(name === 'iframe' ? 'div' : name, options)) as typeof document.createElement)
    const page = '<main>One local note</main>'
    const expand = vi.fn()
    await mount(<HtmlSandboxViewer fileName="note.html" text={page} compact frameTestId="inert" onRequestExpand={expand}/>)
    expect(element.querySelector('[data-testid="inert"]')).not.toBeNull()
    await click('源码查看'); expect(element.querySelector('pre code')?.textContent).toBe(page)
    expect(element.querySelector('[data-testid="inert"]')).toBeNull()
    await click('网页预览'); expect(element.querySelector('pre')).toBeNull()
    await click('全屏'); expect(expand).toHaveBeenCalledOnce()
  })
  it('places the existing offline policy before document text, with only script permission and no referrer', () => {
    const markup = renderToStaticMarkup(<HtmlSandboxViewer text="<p>Offline note</p>" fileName="note.html" hideModeSwitch frameTestId="archived" allowFullscreen={false}/>)
    expect(markup).toContain('sandbox="allow-scripts"')
    expect(markup).toMatch(/referrerPolicy="no-referrer"/iu)
    expect(markup).toContain('data-testid="archived"')
    expect(markup.indexOf('Content-Security-Policy')).toBeLessThan(markup.indexOf('Offline note'))
    expect(ARTIFACT_HTML_FRAME_CSP).toContain("connect-src 'none'")
    expect(markup).not.toContain('<button')
  })
})
