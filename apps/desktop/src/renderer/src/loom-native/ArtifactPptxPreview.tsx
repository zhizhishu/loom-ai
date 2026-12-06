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

export function ArtifactPptxPreview({ preview, fileName }: { preview: LoomArtifactPptxPreview; fileName: string }) {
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
  return <div className="ln-artifact-pptx" aria-label={uiAttribute('{0} 逐页预览', fileName)}>
    {preview.slides.map((slide, index) => <figure key={`${slide.label}-${index}`} className="ln-artifact-pptx-slide" data-hidden={slide.hidden ? 'true' : 'false'}>
      {slide.jpegBase64
        ? <img src={`data:image/jpeg;base64,${slide.jpegBase64}`} alt={uiAttribute('{0} 第 {1} 页 {2}', fileName, index + 1, slide.label)}/>
        : <div className="ln-artifact-pptx-hidden" aria-label={uiAttribute('{0} 隐藏页占位', slide.label)}/>}
      <figcaption>{index + 1} · {slide.label}</figcaption>
    </figure>)}
  </div>
}
