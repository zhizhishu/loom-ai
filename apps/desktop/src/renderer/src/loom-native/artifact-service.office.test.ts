import { describe, expect, it } from 'vitest'
import type { LoomArtifactPptxPreview } from '@contracts'
import {
  artifactDownload,
  hasPdfMagic,
  isConvertedWordPreview,
  previewStateFromResult,
  type LoomArtifactPreviewPayload
} from './artifact-service'

// 只吃 Core 回执里的字段，不编造第三条形状：docx 的 PDF 是转换产物，原件另在 originalBytesBase64。
const PDF_BASE64 = 'JVBERi0='
const DOCX_BASE64 = 'UEsDBA=='
const DOCX_BYTES = [0x50, 0x4b, 0x03, 0x04]
const PNG_BASE64 = 'iVBORw=='

const payload = (over: Partial<LoomArtifactPreviewPayload> = {}): LoomArtifactPreviewPayload => ({
  artifactId: 'artifact_fixture',
  relativePath: 'out/report.docx',
  contentType: null,
  sizeBytes: 4,
  sha256: 'fixture_digest',
  text: null,
  bytesBase64: PDF_BASE64,
  mediaType: 'application/pdf',
  unavailableReason: null,
  ...over
})

const slides = (status: LoomArtifactPptxPreview['status']): LoomArtifactPptxPreview => ({
  status, missingDependency: status === 'missing_dependency' ? 'soffice' : null,
  error: status === 'conversion_failed' ? 'soffice exited 1' : null, slides: []
})

const bytesOf = (download: { bytes: Uint8Array } | null): number[] | null =>
  download === null ? null : Array.from(download.bytes)

describe('docx keeps the converted PDF and the original apart', () => {
  it('routes the converted PDF to the pdf viewer and downloads the original docx', () => {
    const state = previewStateFromResult(payload({ originalBytesBase64: DOCX_BASE64 }))
    expect(state).toMatchObject({ status: 'media', converted: true, media: { mediaType: 'application/pdf', kind: 'pdf' } })
    const download = artifactDownload(state, 'report.docx')
    expect(download).toMatchObject({ name: 'report.docx', source: 'original', mediaType: 'application/octet-stream' })
    expect(bytesOf(download)).toEqual(DOCX_BYTES)
  })

  it('never names the converted PDF as the docx download', () => {
    const state = previewStateFromResult(payload())
    expect(state).toMatchObject({ status: 'media', converted: true })
    expect(artifactDownload(state, 'report.docx')).toBeNull()
  })

  it('refuses to feed docx bytes to the pdf viewer even when Core labels them application/pdf', () => {
    const state = previewStateFromResult(payload({ bytesBase64: PNG_BASE64, originalBytesBase64: DOCX_BASE64 }))
    expect(state.status).toBe('error')
    expect(state).not.toHaveProperty('media')
    expect(artifactDownload(state, 'report.docx')?.source).toBe('original')
  })

  it('shows the Core conversion reason and still downloads the original', () => {
    const state = previewStateFromResult(payload({
      relativePath: 'out/报告.docx', bytesBase64: null, mediaType: null,
      originalBytesBase64: DOCX_BASE64, previewError: 'soffice is not installed'
    }))
    expect(state).toMatchObject({ status: 'error', message: 'soffice is not installed' })
    expect(bytesOf(artifactDownload(state, '报告.docx'))).toEqual(DOCX_BYTES)
  })

  it('does not treat a non-pdf media type as a converted preview', () => {
    const state = previewStateFromResult(payload({
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytesBase64: DOCX_BASE64, originalBytesBase64: DOCX_BASE64
    }))
    expect(state.status).toBe('error')
    expect(artifactDownload(state, 'report.docx')?.source).toBe('original')
  })

  it('keeps an original even when the artifact is unavailable', () => {
    const state = previewStateFromResult(payload({ bytesBase64: null, mediaType: null, unavailableReason: 'too_large', originalBytesBase64: DOCX_BASE64 }))
    expect(state).toMatchObject({ status: 'unavailable', reason: 'too_large' })
    expect(artifactDownload(state, 'report.docx')?.source).toBe('original')
  })
})

describe('pptx page previews keep the original download', () => {
  it.each(['ready', 'missing_dependency', 'conversion_failed'] as const)('downloads the original in %s', status => {
    const state = previewStateFromResult(payload({
      relativePath: 'out/deck.pptx', mediaType: null, bytesBase64: null,
      pptxPreview: slides(status), originalBytesBase64: DOCX_BASE64
    }))
    expect(state).toMatchObject({ status: 'pptx', pptx: { status } })
    expect(artifactDownload(state, 'deck.pptx')).toMatchObject({ name: 'deck.pptx', source: 'original' })
  })

  it('keeps the old shape when Core hands out no original', () => {
    const preview = slides('missing_dependency')
    expect(previewStateFromResult(payload({ relativePath: 'out/deck.pptx', mediaType: null, bytesBase64: null, pptxPreview: preview })))
      .toEqual({ status: 'pptx', pptx: preview })
  })
})

describe('xlsx and text downloads stay the archived bytes', () => {
  it('downloads the spreadsheet bytes themselves', () => {
    const state = previewStateFromResult(payload({
      relativePath: 'out/table.xlsx', bytesBase64: PNG_BASE64, mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    }))
    expect(state).toMatchObject({ status: 'media', media: { kind: 'spreadsheet' } })
    expect(artifactDownload(state, 'table.xlsx')).toMatchObject({ name: 'table.xlsx', source: 'archived', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  })

  it('downloads archived text as UTF-8 bytes', () => {
    const state = previewStateFromResult(payload({ relativePath: 'out/notes.md', text: '# 标题', mediaType: null, bytesBase64: null }))
    expect(state).toEqual({ status: 'ready', text: '# 标题' })
    expect(new TextDecoder().decode(artifactDownload(state, 'notes.md')!.bytes)).toBe('# 标题')
  })
})

describe('pdf magic and converted-path detection', () => {
  it('only accepts the %PDF- header', () => {
    expect(hasPdfMagic(Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d]))).toBe(true)
    expect(hasPdfMagic(Uint8Array.from([0x89, 0x50, 0x4e, 0x47]))).toBe(false)
    expect(hasPdfMagic(Uint8Array.from([0x25, 0x50]))).toBe(false)
    expect(hasPdfMagic(new Uint8Array())).toBe(false)
  })

  it('judges converted word paths by the last segment only', () => {
    expect(isConvertedWordPreview('out/报告.docx')).toBe(true)
    expect(isConvertedWordPreview('out\\legacy.doc')).toBe(false)
    expect(isConvertedWordPreview('out/report.pdf')).toBe(false)
    expect(isConvertedWordPreview('docx/notes.md')).toBe(false)
    expect(isConvertedWordPreview('out/noext')).toBe(false)
  })
})
