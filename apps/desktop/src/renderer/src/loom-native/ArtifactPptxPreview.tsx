import { useEffect, useRef, useState } from 'react'
import { useViewerFullscreen } from './viewer-fullscreen'
import './presentation-viewer.css'
import type { InterfaceLanguage, LoomArtifactPptxPreview } from '@contracts'
import { uiAttribute, useInterfaceLanguage } from '../interface-language'

// Core 只报这三种缺失（crates/loom-core/src/loom/pptx_preview.rs:421），别的取值一律当认不出。
type MissingTool = 'soffice' | 'pdftoppm' | 'soffice,pdftoppm' | 'unknown'

type HintCopy = { headline: string; install: string; reported?: string }

// 工具装在连接的电脑上；服务先看自带运行时，再按自己的 PATH 找命令（pptx_preview.rs:35-69），
// 所以 PATH 改过要重启服务。这里不下载、不安装、不调用安装器。
const PATH_GUIDE: Record<InterfaceLanguage, string> = {
  'zh-CN': 'PATH 里要能直接找到这些命令；改过 PATH 后请重启连接的 App 或服务，再重新打开这份成果重试。这里不会自动下载或安装。',
  en: "The tools must be found on the connected service's PATH; after changing PATH, restart the connected app or service, then reopen this artifact. Nothing is downloaded or installed automatically."
}

const HINTS: Record<InterfaceLanguage, Record<MissingTool, HintCopy>> = {
  'zh-CN': {
    soffice: { headline: '这台电脑缺少 LibreOffice', install: '请在连接的电脑上安装 LibreOffice，并让它自带的 soffice 命令可用。' },
    pdftoppm: { headline: '这台电脑缺少 Poppler（pdftoppm）', install: '已检测到 LibreOffice，还缺把 PDF 拆成页面图的 Poppler：请装好 pdftoppm 命令。' },
    'soffice,pdftoppm': { headline: '这台电脑缺少 LibreOffice 和 Poppler（pdftoppm）', install: '请装好 LibreOffice（soffice）和 Poppler（pdftoppm）：前者把 PPT 转成 PDF，后者拆成页面图。' },
    unknown: { headline: '这台电脑还缺逐页预览要用的转换工具', install: '这份 PPT 暂时没法逐页预览，请检查 LibreOffice（soffice）和 Poppler（pdftoppm）是否都装好了。', reported: '报告为缺少：{0}' }
  },
  en: {
    soffice: { headline: 'This computer is missing LibreOffice', install: 'Install LibreOffice on the connected computer so its soffice command is available.' },
    pdftoppm: { headline: 'This computer is missing Poppler (pdftoppm)', install: 'LibreOffice was found; Poppler is missing. Install the pdftoppm command.' },
    'soffice,pdftoppm': { headline: 'This computer is missing LibreOffice and Poppler (pdftoppm)', install: 'Install LibreOffice (soffice) and Poppler (pdftoppm): the first converts the PPT to PDF, the second splits it into page images.' },
    unknown: { headline: 'This computer is missing a tool slide previews need', install: 'This PPT cannot be previewed page by page yet; check that LibreOffice (soffice) and Poppler (pdftoppm) are both installed.', reported: 'Reported as missing: {0}' }
  }
}

/** 只认合同里的三个值；大小写不同、空值和陌生值都是 unknown，不硬套到某一件工具上。 */
function missingTool(value: string | null): MissingTool {
  return value === 'soffice' || value === 'pdftoppm' || value === 'soffice,pdftoppm' ? value : 'unknown'
}

/** 缺件提示：标题说缺哪一件，install 只讲去哪装、放哪条 PATH、怎么重试。 */
export function dependencyHint(value: string | null, language: InterfaceLanguage): { headline: string; install: string; reported: string | null } {
  const tool = missingTool(value)
  const copy = HINTS[language][tool]
  const reported = tool === 'unknown' ? (value ?? '').trim() : ''
  return {
    headline: copy.headline,
    install: `${copy.install} ${PATH_GUIDE[language]}`,
    reported: reported === '' || copy.reported === undefined ? null : copy.reported.replace('{0}', reported)
  }
}

export type ArtifactPptxPreviewProps = {
  preview: LoomArtifactPptxPreview
  fileName: string
  compact?: boolean
  /** One-based, as printed on the controls. */
  initialSlide?: number
  onRequestExpand?: () => void
}

export function ArtifactPptxPreview({ preview, fileName, ...controls }: ArtifactPptxPreviewProps) {
  const language = useInterfaceLanguage()
  if (preview.status === 'missing_dependency') {
    const hint = dependencyHint(preview.missingDependency, language)
    return <div className="ln-artifact-state" data-state="unavailable" data-dependency={preview.missingDependency ?? undefined}>
      <strong>{hint.headline}</strong>
      <p className="ln-artifact-fact-note">{hint.install}</p>
      {hint.reported !== null && <p className="ln-artifact-fact-note" data-hint="reported">{hint.reported}</p>}
      <p className="ln-artifact-fact-note">{uiAttribute('当前先按原有二进制成果处理，不展示正文。')}</p>
    </div>
  }
  if (preview.status === 'conversion_failed') {
    return <div className="ln-artifact-state" data-state="error" role="alert">
      {uiAttribute('PPT 逐页预览转换失败{0}', preview.error ? `：${preview.error}` : '。')}
    </div>
  }
  if (preview.slides.length === 0) return <div className="ln-artifact-state" data-state="unavailable">{uiAttribute('这个 PPT 没有可显示的页面。')}</div>
  return <Presentation key={JSON.stringify([fileName, controls.initialSlide])} preview={preview} fileName={fileName} {...controls}/>
}

// Interaction reference: movo PresentationEditor.vue (MIT). LOOM renders its own
// immutable server page images; no editor, Fabric canvas or upstream code is bundled.
function Presentation({ preview, fileName, compact = false, initialSlide = 1, onRequestExpand }: ArtifactPptxPreviewProps) {
  const en = useInterfaceLanguage() === 'en'
  const count = preview.slides.length
  const clamp = (n: number) => Math.min(count, Math.max(1, Number.isFinite(n) ? Math.trunc(n) : 1))
  const [requested, select] = useState(() => clamp(initialSlide))
  const page = clamp(requested)
  const [overview, setOverview] = useState(false)
  const screen = useViewerFullscreen()
  const small = compact && !screen.full
  const strip = useRef<HTMLDivElement>(null)
  const current = preview.slides[page - 1]
  const prev = en ? 'Previous slide' : '上一页'
  const next = en ? 'Next slide' : '下一页'
  const move = (step: number) => select(n => clamp(clamp(n) + step))
  const slideNumber = (n: number) => en ? `Slide ${n} / ${count}` : `第 ${n} / ${count} 页`
  // Scope auto-scrolling to the strip. scrollIntoView would move the enclosing chat.
  useEffect(() => {
    const rail = strip.current
    const item = rail?.querySelector<HTMLButtonElement>('[aria-current="page"]')
    if (!rail || !item) return
    const left = item.getBoundingClientRect().left - rail.getBoundingClientRect().left
    if (left < 0) rail.scrollLeft += left
    else if (left + item.offsetWidth > rail.clientWidth) rail.scrollLeft += left + item.offsetWidth - rail.clientWidth
  }, [page, small, overview, screen.full])
  const image = (n: number, thumbnail = false) => {
    const slide = preview.slides[n - 1]
    return slide.jpegBase64
      ? <img src={`data:image/jpeg;base64,${slide.jpegBase64}`} alt={thumbnail ? '' : `${fileName} · ${slideNumber(n)} · ${slide.label}`} loading={thumbnail ? 'lazy' : 'eager'}/>
      : <span className="ln-slide-empty">{slide.hidden ? (en ? 'Hidden slide' : '隐藏页') : (en ? 'No slide image' : '暂无页图')}</span>
  }
  const showAll = overview && !small && !screen.full
  return <div ref={screen.host} className="ln-reader ln-slide-reader" tabIndex={0} data-compact={small} data-full={screen.full}
    aria-label={uiAttribute('{0} 逐页预览', fileName)} onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return
      if (event.key === ' ' && event.target instanceof HTMLElement && event.target.closest('button')) return
      const delta = ['ArrowRight', 'ArrowDown', ' '].includes(event.key) ? 1 : ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 : 0
      if (delta) { event.preventDefault(); event.stopPropagation(); setOverview(false); move(delta) }
    }}>
    {!showAll ? <div className="ln-slide-stage" data-page={page} data-hidden={current.hidden} onClick={e => {
      if (!(e.target instanceof HTMLElement && e.target.closest('button'))) screen.host.current?.focus({ preventScroll: true })
    }}>
      {image(page)}
      <button type="button" className="ln-slide-arrow back" aria-label={prev} disabled={page <= 1} onClick={() => move(-1)}>‹</button>
      <button type="button" className="ln-slide-arrow forward" aria-label={next} disabled={page >= count} onClick={() => move(1)}>›</button>
    </div> : <div className="ln-slide-overview">
      {preview.slides.map((slide, index) => <button type="button" key={index} data-hidden={slide.hidden} aria-label={slideNumber(index + 1)}
        onClick={() => { select(index + 1); setOverview(false); screen.host.current?.focus({ preventScroll: true }) }}>
        <span>{image(index + 1, true)}</span><small>{index + 1} · {slide.label}</small>
      </button>)}
    </div>}
    <div className="ln-reader-toolbar" role="group" aria-label={en ? 'Presentation controls' : '放映控制'}>
      <span className="ln-reader-count" aria-live="polite">{slideNumber(page)}</span>
      {!small && !screen.full && <>
        <button type="button" aria-pressed={!showAll} onClick={() => setOverview(false)}>{en ? 'Slide' : '单页翻页'}</button>
        <button type="button" aria-pressed={showAll} onClick={() => setOverview(true)}>{en ? 'Overview' : '全部纵览'}</button>
      </>}
      <button type="button" className="ln-reader-end" onClick={() => {
        if (screen.full) screen.close()
        else if (onRequestExpand && small) onRequestExpand()
        else { setOverview(false); screen.open() }
      }}>{screen.full ? (en ? 'Exit fullscreen' : '退出全屏') : small ? (en ? 'Expand' : '展开') : (en ? 'Present' : '全屏放映')}</button>
    </div>
    {!small && !screen.full && !showAll && <div className="ln-slide-strip" ref={strip} aria-label={en ? 'Slide thumbnails' : '幻灯片缩略图'}>
      {preview.slides.map((slide, index) => <button key={index} type="button" aria-label={slideNumber(index + 1)}
        title={slide.label} aria-current={index + 1 === page ? 'page' : undefined} onClick={() => select(index + 1)}>
        {image(index + 1, true)}<small>{index + 1}</small>
      </button>)}
    </div>}
  </div>
}
