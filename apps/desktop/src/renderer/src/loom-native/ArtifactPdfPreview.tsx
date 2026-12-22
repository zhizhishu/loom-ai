import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { Icon } from './icons'
import {
  openArtifactPdf,
  pdfPageGeometry,
  pdfPageSlotSize,
  pdfRenderErrorMessage,
  type ArtifactPdfDocument
} from './artifact-pdf'
import './artifact-ux.css'
import './presentation-viewer.css'
import { uiAttribute, useInterfaceLanguage } from '../interface-language'

/**
 * 成果与聊天共用的 PDF 阅读器：单页或连续滚动；搜索仅读取文档本身的文本层。
 *
 * 只做展示：字节由调用方提供（PDF 或转换后的 Word），这里既不重新读取文件，
 * 也不写任何核验/验收状态。渲染全部在画布上完成——不用 PDF 自带的 viewer，
 * 也就不会把文档里的脚本或外链带进 Electron 渲染进程。
 *
 * 内存上限是硬要求：8MiB/数百页的文档不能把每一页都画进画布。这里给每页只留
 * 一个「页高占位 + 页码」，用 IntersectionObserver 把视口附近的页标成 live，
 * 只有 live 页持有画布 backing store；离屏、切档、缩放都会把 canvas.width/height
 * 归零（立即释放位图），所以同驻留的页数由视口高度决定，与文档页数无关。
 */

const MIN_ZOOM = 0.5
const MAX_ZOOM = 3
const ZOOM_STEP = 0.25
/** 视口外再留一屏：滚动时下一批页已经画好，但活动页数仍是常数。 */
const PDF_PAGE_ROOT_MARGIN = '900px 0px'
/** 没有 IntersectionObserver 时只兜底当前可读页及邻页，不退回「整本一起渲染」。 */
const FALLBACK_RADIUS = 1

type CancelableRender = { cancel(): void; promise: Promise<void> }

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100))
}

function deviceRatio(): number {
  const ratio = typeof window === 'undefined' ? 1 : window.devicePixelRatio
  return Number.isFinite(ratio) && ratio > 0 ? Math.min(ratio, 2) : 1
}

/** 释放一张画布的位图内存：宽高一归零，backing store 立刻回收。 */
function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0
  canvas.height = 0
}

export type ArtifactPdfPageProps = {
  pdfDocument: PDFDocumentProxy | null
  pageNumber: number
  scale: number
  /** 在视口附近才渲染；离屏页只保留占位与页码。 */
  live: boolean
  /** 首页尺寸在当前缩放下的大小，用于未渲染页的占位。 */
  slot: { width: number; height: number }
  onError(cause: unknown): void
}

/**
 * 单页：自己负责画布的生命周期。live 变 false、缩放变化、文档变化、卸载都会
 * 取消渲染任务并把 canvas 归零，绝不留一份离屏位图在内存里。
 */
export function ArtifactPdfPage({
  pdfDocument, pageNumber, scale, live, slot, onError
}: ArtifactPdfPageProps): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  // 已渲染过的真实页高按 scale 记住：再次离屏/回屏时占位与真实页一致，滚动条不跳。
  const [rendered, setRendered] = useState<{ scale: number; height: number; width: number } | null>(null)
  const [pageText, setPageText] = useState('')
  const renderedHeight = rendered !== null && rendered.scale === scale ? rendered.height : null

  useEffect(() => {
    const canvas = canvasRef.current
    if (canvas === null) return
    if (pdfDocument === null || !live) {
      // 未就绪或离屏：只留占位，位图立即放手。
      releaseCanvas(canvas)
      setPageText('')
      return
    }
    let cancelled = false
    let task: CancelableRender | null = null
    let proxy: { cleanup(): void } | null = null
    void (async () => {
      try {
        const page = await pdfDocument.getPage(pageNumber)
        if (cancelled) return
        proxy = page
        const viewport = page.getViewport({ scale })
        const geometry = pdfPageGeometry(viewport.width, viewport.height, deviceRatio())
        canvas.width = geometry.pixels.width
        canvas.height = geometry.pixels.height
        canvas.style.width = `${geometry.css.width}px`
        canvas.style.height = `${geometry.css.height}px`
        const renderTask = page.render({ canvas, viewport, transform: geometry.transform })
        task = renderTask
        setRendered({ scale, ...geometry.css })
        // 用局部常量 await：`task` 会被 cleanup 闭包读写，控制流分析不保留它的收窄结果。
        await renderTask.promise
        if (!cancelled) {
          try {
            const content = await page.getTextContent()
            if (!cancelled) {
              const extracted = content.items
                .map(item => ('str' in item && typeof item.str === 'string' ? item.str : ''))
                .join('')
                .trim()
              setPageText(extracted)
            }
          } catch {
            // Text extraction is best-effort for accessibility; canvas already rendered.
          }
        }
      } catch (cause) {
        if (cancelled) return
        // 取消是滚动/缩放导致的，不是错误；其余失败必须显示出来，不能留白冒充成功。
        if (cause instanceof Error && cause.name === 'RenderingCancelledException') return
        onError(cause)
      }
    })()
    return () => {
      cancelled = true
      try {
        task?.cancel()
      } catch {
        // 渲染已经结束时 cancel 会抛，这不是失败。
      }
      releaseCanvas(canvas)
      // 连工人侧的操作符/字体也还回去：页面滚出视口后只剩占位，不再替它留解析结果。
      try {
        proxy?.cleanup()
      } catch {
        // 清理失败不影响释放：画布已经归零。
      }
    }
  }, [pdfDocument, pageNumber, scale, live, onError])

  return <div
    className="ln-artifact-pdf-page"
    data-page={pageNumber}
    data-live={live ? 'true' : 'false'}
    data-rendered={renderedHeight === null ? 'false' : 'true'}
    style={{ height: `${renderedHeight ?? slot.height}px`, width: `${rendered?.scale === scale ? rendered.width : slot.width}px` }}
  >
    <canvas ref={canvasRef} aria-hidden="true"/>
    {pageText && <span className="ln-artifact-pdf-page-text">{pageText}</span>}
    <span className="ln-artifact-pdf-page-number">{pageNumber}</span>
  </div>
}

type ReadingMode = 'page' | 'scroll'
type Dimensions = { width: number; height: number }
type MatchPage = { page: number; count: number }
type Snippet = { before: string; match: string; after: string }
type PdfSource = Pick<PDFDocumentProxy, 'getPage' | 'numPages'>

// Interaction references: codeg pdf-viewer.tsx and movo PdfDocumentViewer.vue
// (MIT). LOOM keeps its own worker, canvas budget and read-only document lifecycle.
function literalPattern(query: string): RegExp {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'giu')
}

async function readPageText(doc: PdfSource, n: number) {
  const page = await doc.getPage(n)
  try {
    const { items } = await page.getTextContent()
    return items.map(item => 'str' in item ? item.str + (item.hasEOL ? ' ' : '') : '').join('').replace(/\s+/gu, ' ')
  } finally {
    // PDF.js defers cleanup if a page still has an active render task.
    page.cleanup()
  }
}

/** Keep only a count per matching page, not one record per letter in a large PDF. */
export async function findPdfPages(doc: PdfSource, query: string, obsolete: () => boolean) {
  const pages: MatchPage[] = []
  let skipped = 0
  let total = 0
  const term = query.trim().replace(/\s+/gu, ' ')
  if (!term) return { pages, total, skipped }
  const pattern = literalPattern(term)
  for (let page = 1; page <= doc.numPages && !obsolete(); page++) {
    try {
      const text = await readPageText(doc, page)
      if (obsolete()) break
      let count = 0
      for (const _ of text.matchAll(pattern)) count++
      if (count) { pages.push({ page, count }); total += count }
    } catch { if (!obsolete()) skipped++ }
  }
  return { pages, total, skipped }
}

function locate(pages: MatchPage[], index: number) {
  for (const part of pages) {
    if (index < part.count) return { page: part.page, within: index }
    index -= part.count
  }
  return null
}

function PdfSearch({ doc, go, en }: { doc: PDFDocumentProxy | null; go(n: number): void; en: boolean }) {
  const [value, setValue] = useState('')
  const term = value.trim().replace(/\s+/gu, ' ')
  const [found, setFound] = useState<{ term: string; total: number; pages: MatchPage[]; skipped: number } | null>(null)
  const [index, setIndex] = useState(0)
  const [snippet, setSnippet] = useState<Snippet | null>(null)
  const goRef = useRef(go)
  useEffect(() => { goRef.current = go }, [go])
  useEffect(() => {
    let stale = false
    setFound(null); setIndex(0); setSnippet(null)
    if (!term || !doc) return
    const timer = window.setTimeout(() => {
      void findPdfPages(doc, term, () => stale).then(result => {
        if (!stale) setFound({ term, ...result })
      })
    }, 180)
    return () => { stale = true; window.clearTimeout(timer) }
  }, [doc, term])
  const matches = found?.term === term ? found : null
  const hit = useMemo(() => matches && locate(matches.pages, index), [matches, index])
  useEffect(() => {
    let stale = false
    setSnippet(null)
    if (!hit || !doc) return
    goRef.current(hit.page)
    void readPageText(doc, hit.page).then(text => {
      if (stale) return
      let ordinal = 0
      for (const match of text.matchAll(literalPattern(term))) {
        if (ordinal++ !== hit.within) continue
        const start = match.index
        const end = start + match[0].length
        setSnippet({ before: text.slice(Math.max(0, start - 32), start), match: match[0], after: text.slice(end, end + 40) })
        break
      }
    }).catch(() => {})
    return () => { stale = true }
  }, [hit, term, doc])
  const total = matches?.total ?? 0
  const step = (d: number) => { if (total > 0) setIndex(i => (i + d + total) % total) }
  return <>
    <div className="ln-pdf-searchbar" role="search">
      <input type="search" value={value} disabled={!doc} aria-label={en ? 'Find in document' : '文档内搜索'} placeholder={en ? 'Find in document' : '在文档中查找'}
        onChange={e => setValue(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1) } }}/>
      <output aria-live="polite">{term && (matches ? `${total ? index + 1 : 0} / ${total}` : (en ? 'Searching…' : '查找中…'))}</output>
      <button type="button" aria-label={en ? 'Previous match' : '上一个匹配'} disabled={!total} onClick={() => step(-1)}>↑</button>
      <button type="button" aria-label={en ? 'Next match' : '下一个匹配'} disabled={!total} onClick={() => step(1)}>↓</button>
    </div>
    {matches && matches.skipped > 0 && <small>{en ? `Could not search ${matches.skipped} pages` : `有 ${matches.skipped} 页未能搜索`}</small>}
    {hit && snippet && <p className="ln-pdf-hit">{en ? `Page ${hit.page}: ` : `第 ${hit.page} 页：`}{snippet.before}<mark>{snippet.match}</mark>{snippet.after}</p>}
  </>
}

export type ArtifactPdfPreviewProps = { bytes: Uint8Array; fileName: string; initialMode?: ReadingMode }

export function ArtifactPdfPreview(props: ArtifactPdfPreviewProps): React.JSX.Element {
  // Identity changes unmount the previous document, canvas, pending search and
  // snippets before painting anything for a different file, even under the same name.
  const [source, setSource] = useState({ bytes: props.bytes, fileName: props.fileName, revision: 0 })
  if (source.bytes !== props.bytes || source.fileName !== props.fileName)
    setSource({ bytes: props.bytes, fileName: props.fileName, revision: source.revision + 1 })
  return <PdfReader key={source.revision} {...props}/>
}

function PdfReader({ bytes, fileName, initialMode = 'page' }: ArtifactPdfPreviewProps) {
  const en = useInterfaceLanguage() === 'en'
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [firstSize, setFirstSize] = useState<Dimensions | null>(null)
  const [pageSize, setPageSize] = useState<{ page: number; size: Dimensions } | null>(null)
  const [mode, setMode] = useState(initialMode)
  const [page, setPage] = useState(1)
  const [draft, setDraft] = useState<string | null>(null)
  const [fit, setFit] = useState<'width' | 'page' | 'manual'>('width')
  const [zoom, setZoom] = useState(1)
  const [viewport, setViewport] = useState<Dimensions>({ width: 0, height: 0 })
  const [visible, setVisible] = useState<ReadonlySet<number>>(() => new Set())
  const pagesRef = useRef<HTMLDivElement>(null)
  const pendingScroll = useRef<number | null>(null)
  const programmaticTop = useRef<number | null>(null)
  const total = doc?.numPages ?? 0
  useEffect(() => {
    let stale = false
    let opened: ArtifactPdfDocument | null = null
    setError(null); setDoc(null); setFirstSize(null); setPageSize(null); setPage(1)
    void (async () => {
      try {
        const result = await openArtifactPdf(bytes)
        if (stale) { void result.destroy().catch(() => {}); return }
        opened = result
        const first = await result.document.getPage(1)
        if (stale) return
        const { width, height } = first.getViewport({ scale: 1 })
        setFirstSize({ width, height }); setDoc(result.document)
      } catch (cause) { if (!stale) setError(pdfRenderErrorMessage(cause)) }
    })()
    return () => { stale = true; if (opened) void opened.destroy().catch(() => {}) }
  }, [bytes, attempt])
  useEffect(() => {
    const host = pagesRef.current
    if (!host) return
    const measure = () => setViewport({ width: host.clientWidth, height: host.clientHeight })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => observer.disconnect()
  }, [doc, error])
  useEffect(() => {
    if (!doc || mode !== 'page' || page <= 1) return
    let stale = false
    void doc.getPage(page).then(proxy => {
      if (stale) return
      const { width, height } = proxy.getViewport({ scale: 1 })
      setPageSize({ page, size: { width, height } })
    }).catch(() => {})
    return () => { stale = true }
  }, [doc, page, mode])

  const size = mode === 'page' && pageSize?.page === page ? pageSize.size : firstSize
  const sx = size && viewport.width > 8 ? (viewport.width - 8) / size.width : 1
  const sy = size && viewport.height > 8 ? (viewport.height - 8) / size.height : 1
  const scale = fit === 'manual' ? zoom : Math.min(MAX_ZOOM, fit === 'width' ? sx : Math.min(sx, sy))
  const slot = size ? pdfPageSlotSize(size.width, size.height, scale) : { width: 1, height: 1 }
  const changeZoom = (d: number) => { setZoom(clampZoom(scale + d)); setFit('manual') }
  const scrollToPage = useCallback((n: number) => {
    const host = pagesRef.current
    const node = host?.querySelector<HTMLElement>(`[data-page="${n}"]`)
    if (host && node) {
      host.scrollTop = Math.max(0, node.offsetTop - 4)
      programmaticTop.current = host.scrollTop
    }
  }, [])
  const navigate = useCallback((n: number) => {
    if (!Number.isSafeInteger(n) || n < 1 || n > total) return
    setPage(n); setDraft(null)
    if (mode === 'scroll') scrollToPage(n)
    else if (pagesRef.current) pagesRef.current.scrollTop = 0
  }, [total, mode, scrollToPage])
  const switchMode = (next: ReadingMode) => {
    if (next === mode) return
    pendingScroll.current = next === 'scroll' ? page : null
    setDraft(null); setMode(next)
  }
  useEffect(() => {
    if (mode === 'scroll' && pendingScroll.current !== null) {
      scrollToPage(pendingScroll.current); pendingScroll.current = null
    }
    if (mode === 'page' && pagesRef.current) pagesRef.current.scrollTop = 0
  }, [mode, scrollToPage])
  // Binary search in DOM order; scrolling near the end must not scan every page.
  const trackScroll = () => {
    const host = pagesRef.current
    if (!host || mode !== 'scroll' || !total) return
    if (host.scrollTop === programmaticTop.current) return
    programmaticTop.current = null
    if (host.scrollHeight > host.clientHeight && host.scrollTop + host.clientHeight >= host.scrollHeight - 1) { setPage(total); return }
    const top = host.scrollTop + Math.min(40, host.clientHeight / 2)
    let left = 0, right = total - 1
    while (left < right) {
      const mid = Math.ceil((left + right) / 2)
      if ((host.children[mid] as HTMLElement).offsetTop <= top) left = mid
      else right = mid - 1
    }
    setPage(left + 1)
  }
  useEffect(() => {
    const host = pagesRef.current
    setVisible(new Set())
    if (!host || mode !== 'scroll' || !doc || typeof IntersectionObserver === 'undefined') return
    let active = true
    const observer = new IntersectionObserver(entries => {
      if (!active) return
      setVisible(previous => {
        const result = new Set(previous)
        for (const entry of entries) {
          const n = Number((entry.target as HTMLElement).dataset.page)
          if (entry.isIntersecting) result.add(n)
          else result.delete(n)
        }
        return result
      })
    }, { root: host, rootMargin: PDF_PAGE_ROOT_MARGIN })
    for (const node of host.children) observer.observe(node)
    return () => { active = false; observer.disconnect() }
  }, [mode, doc])
  const fail = useCallback((cause: unknown) => setError(pdfRenderErrorMessage(cause)), [])
  if (error) return <div className="ln-artifact-state" data-state="error" role="alert">{error}
    <button type="button" className="ln-artifact-retry" onClick={() => setAttempt(a => a + 1)}>{uiAttribute('重试')}</button>
  </div>
  const draw = (n: number) => <ArtifactPdfPage key={n} pageNumber={n} pdfDocument={doc} slot={slot} scale={scale} onError={fail}
    live={mode === 'page' || (typeof IntersectionObserver === 'undefined' ? Math.abs(page - n) <= FALLBACK_RADIUS : visible.has(n))}/>
  const commitPage = () => {
    if (draft !== null && /^\d+$/u.test(draft.trim())) navigate(Number(draft))
    setDraft(null)
  }
  return <div className="ln-reader ln-artifact-pdf" data-state={doc ? 'ready' : 'loading'} data-mode={mode} onKeyDown={e => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault()
      const field = e.currentTarget.querySelector<HTMLInputElement>('input[type=search]')
      field?.focus(); field?.select()
    }
  }}>
    <div className="ln-reader-toolbar" role="toolbar" aria-label={uiAttribute('PDF 预览控制')}>
      <button type="button" disabled={!doc} aria-pressed={mode === 'page'} onClick={() => switchMode('page')}>{en ? 'Single page' : '单页翻页'}</button>
      <button type="button" disabled={!doc} aria-pressed={mode === 'scroll'} onClick={() => switchMode('scroll')}>{en ? 'Continuous' : '连续滚动'}</button>
      <button type="button" disabled={page <= 1} aria-label={en ? 'Previous page' : '上一页'} onClick={() => navigate(page - 1)}>‹</button>
      <input className="ln-pdf-jump" inputMode="numeric" aria-label={en ? 'Page number' : '页码'} disabled={!doc} value={draft ?? String(page)} onChange={e => setDraft(e.target.value)}
        onFocus={e => e.target.select()} onBlur={commitPage} onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); commitPage() }
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setDraft(null) }
        }}/><span className="ln-reader-count">/ {total || '–'}</span>
      <button type="button" disabled={page >= total} aria-label={en ? 'Next page' : '下一页'} onClick={() => navigate(page + 1)}>›</button>
      <button type="button" disabled={!doc || scale <= MIN_ZOOM} aria-label={uiAttribute('缩小')} onClick={() => changeZoom(-ZOOM_STEP)}><Icon name="minus" size={14}/></button>
      <span className="ln-reader-count">{Math.round(scale * 100)}%</span>
      <button type="button" disabled={!doc || scale >= MAX_ZOOM} aria-label={uiAttribute('放大')} onClick={() => changeZoom(ZOOM_STEP)}><Icon name="plus" size={14}/></button>
      <button type="button" disabled={!doc} aria-pressed={fit === 'width'} aria-label={uiAttribute('适配宽度')} onClick={() => setFit('width')}>{en ? 'Fit width' : '适合宽度'}</button>
      <button type="button" disabled={!doc} aria-pressed={fit === 'page'} onClick={() => setFit('page')}>{en ? 'Fit page' : '适合整页'}</button>
    </div>
    <PdfSearch doc={doc} go={navigate} en={en}/>
    <div className="ln-artifact-pdf-pages-scroll" ref={pagesRef} role="document" onScroll={trackScroll} aria-label={uiAttribute('{0} PDF 预览', fileName)}>
      {!total ? <div className="ln-artifact-state" role="status">{uiAttribute('正在打开 PDF…')}</div>
        : mode === 'page' ? draw(page) : Array.from({ length: total }, (_, i) => draw(i + 1))}
    </div>
  </div>
}
