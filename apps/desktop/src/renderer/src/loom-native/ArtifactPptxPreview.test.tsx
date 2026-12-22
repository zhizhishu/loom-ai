import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { LoomArtifactPptxPreview } from '@contracts'
import { ArtifactPptxPreview, dependencyHint } from './ArtifactPptxPreview'
import { artifactDownload, previewStateFromResult, type LoomArtifactPreviewPayload } from './artifact-service'

// 合同：pptx 只报 soffice / pdftoppm / soffice,pdftoppm（crates/loom-core/src/loom/pptx_preview.rs:421）。
// 这里只吃回执字段，不探测 Host、不下载也不调用安装器；渲染走 SSR 字符串。
const han = /[\u3400-\u9fff]/u
const VALUES: Array<string | null> = ['soffice', 'pdftoppm', 'soffice,pdftoppm', null]

const preview = (missingDependency: string | null): LoomArtifactPptxPreview =>
  ({ status: 'missing_dependency', missingDependency, error: null, slides: [] })

const sourceOf = (file: string): string => readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8')

describe('missing tool hints', () => {
  it('names the tool Core reported and never the other one', () => {
    expect(dependencyHint('soffice', 'zh-CN').headline).toContain('LibreOffice')
    expect(dependencyHint('soffice', 'zh-CN').headline).not.toContain('Poppler')
    expect(dependencyHint('pdftoppm', 'zh-CN').headline).toContain('Poppler')
    expect(dependencyHint('pdftoppm', 'zh-CN').headline).not.toContain('LibreOffice')
    expect(dependencyHint('soffice,pdftoppm', 'zh-CN').headline).toMatch(/LibreOffice.*Poppler/u)
  })

  it('leaves the tool unnamed when the value is missing or out of contract', () => {
    const unknown = dependencyHint(null, 'zh-CN').headline
    expect(unknown).not.toContain('LibreOffice')
    expect(unknown).not.toContain('Poppler')
    for (const value of [null, '', 'Soffice', 'pdftoppm,soffice', 'libreoffice']) {
      const hint = dependencyHint(value, 'zh-CN')
      expect(hint.headline).toBe(unknown)
      expect(hint.reported).toBe(value === null || value === '' ? null : `报告为缺少：${value}`)
    }
  })

  it('keeps every case bilingual and says how the connected service finds the tools', () => {
    expect(new Set(VALUES.map(value => dependencyHint(value, 'zh-CN').headline)).size).toBe(VALUES.length)
    for (const value of VALUES) {
      const chinese = dependencyHint(value, 'zh-CN')
      const english = dependencyHint(value, 'en')
      expect(han.test(chinese.headline + chinese.install)).toBe(true)
      expect(han.test(english.headline + english.install)).toBe(false)
      for (const text of [chinese.install, english.install]) {
        expect(text).toContain('PATH')
        expect(text).toMatch(/重启|restart/u)
        expect(text).toMatch(/不会自动下载或安装|Nothing is downloaded or installed automatically/u)
      }
    }
  })
})

describe('missing dependency notice', () => {
  it('renders the hint under the unchanged state attributes', () => {
    const html = renderToStaticMarkup(<ArtifactPptxPreview preview={preview('pdftoppm')} fileName="deck.pptx"/>)
    expect(html).toContain('data-state="unavailable"')
    expect(html).toContain('data-dependency="pdftoppm"')
    expect(html).toContain('这台电脑缺少 Poppler（pdftoppm）')
    expect(html).toContain('PATH 里要能直接找到这些命令')
    expect(html).toContain('当前先按原有二进制成果处理，不展示正文。')
    expect(html).not.toContain('data-hint="reported"')
  })

  it('shows an unreadable reported value instead of inventing a tool', () => {
    const html = renderToStaticMarkup(<ArtifactPptxPreview preview={preview('soffice legacy')} fileName="deck.pptx"/>)
    expect(html).toContain('data-dependency="soffice legacy"')
    expect(html).toContain('data-hint="reported"')
    expect(html).toContain('报告为缺少：soffice legacy')
  })

  it('takes the live interface language at the render site', () => {
    const component = sourceOf('./ArtifactPptxPreview.tsx')
    expect(component).toContain('const language = useInterfaceLanguage()')
    expect(component).toMatch(/dependencyHint\(\s*preview\.missingDependency\s*,\s*language\s*\)/u)
  })
})

describe('the original file survives a missing tool', () => {
  const payload = (over: Partial<LoomArtifactPreviewPayload> = {}): LoomArtifactPreviewPayload => ({
    artifactId: 'artifact_deck', relativePath: 'out/deck.pptx', contentType: null, sizeBytes: 4,
    sha256: 'fixture_digest', text: null, bytesBase64: null, mediaType: null, unavailableReason: null, ...over
  })

  it('still hands the original deck to the download path', () => {
    const state = previewStateFromResult(payload({
      pptxPreview: preview('soffice,pdftoppm'), originalBytesBase64: 'UEsDBA=='
    }))
    expect(state).toMatchObject({ status: 'pptx', pptx: { status: 'missing_dependency' } })
    const download = artifactDownload(state, 'deck.pptx')
    expect(download).toMatchObject({ name: 'deck.pptx', source: 'original', mediaType: 'application/octet-stream' })
    expect(Array.from(download!.bytes)).toEqual([0x50, 0x4b, 0x03, 0x04])
  })

  it('leaves the ArtifactView download button and pptx render site in place', () => {
    const view = sourceOf('./ArtifactView.tsx')
    expect(view).toMatch(/\{download !== null && <button/u)
    expect(view).toMatch(/data-source=\{download\.source\}/u)
    expect(view).toMatch(/<ArtifactPptxPreview\s+preview=\{preview\.pptx\}\s+fileName=\{fileName\}\s*\/>/u)
    // 缺依赖只是正文降级：视图不能按 missing_dependency 收窄原件交付。
    expect(view).not.toContain('missing_dependency')
  })
})

describe('Wave15 presentation stage', () => {
  const deck: LoomArtifactPptxPreview = { status: 'ready', error: null, missingDependency: null, slides: [
    { label: 'Opening', hidden: false, jpegBase64: 'AA==' },
    { label: 'Notes', hidden: true, jpegBase64: null },
    { label: 'Closing', hidden: false, jpegBase64: 'AQ==' }
  ] }
  it('starts on one selected slide, clamps the one-based index and renders an accessible filmstrip', () => {
    const html = renderToStaticMarkup(<ArtifactPptxPreview preview={deck} fileName="a.pptx" initialSlide={99}/>)
    expect(html).toContain('data-page="3"')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('第 3 / 3 页')
    expect(html).toContain('ln-slide-strip')
    expect(html).not.toContain('class="ln-slide-overview"')
  })
  it('keeps hidden slides in the real page count and omits the thumbnail rail in compact mode', () => {
    const html = renderToStaticMarkup(<ArtifactPptxPreview preview={deck} fileName="a.pptx" initialSlide={2} compact/>)
    expect(html).toContain('data-hidden="true"')
    expect(html).toContain('隐藏页')
    expect(html).toContain('第 2 / 3 页')
    expect(html).not.toContain('ln-slide-strip')
  })
  it('does not invent images when the conversion failed', () => {
    const html = renderToStaticMarkup(<ArtifactPptxPreview preview={{...deck, status: 'conversion_failed', error: 'offline test'}} fileName="a.pptx"/>)
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('ln-slide-stage')
  })
})
