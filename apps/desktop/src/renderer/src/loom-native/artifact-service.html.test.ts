import { describe, expect, it } from 'vitest'
import {
  ARTIFACT_HTML_FRAME_CSP,
  ARTIFACT_HTML_FRAME_SANDBOX,
  artifactDownload,
  artifactHtmlFrameDocument,
  artifactPreviewKind,
  artifactWorkspaceReference,
  previewStateFromResult,
  type LoomArtifactPreviewPayload
} from './artifact-service'

// 网页成果（Canvas 单文件页面）的数据层契约：
// - Core 不把 .html/.htm 当媒体（crates/loom-core/src/loom.rs:1302-1330 的白名单里没有它），
//   归档字节按 UTF-8 文本进 `text`（loom.rs:3972-3976），所以界面拿到的就是原件正文。
// - 视觉预览只用「只放行脚本」的 sandbox iframe 加一条固定 CSP：Canvas 类页面靠运行时脚本挂载，
//   但没有 same-origin，也没有外部资源。这里的测试钉住能力档位、策略原文与「原件逐字符保留」。
const PAYLOAD = (over: Partial<LoomArtifactPreviewPayload> = {}): LoomArtifactPreviewPayload => ({
  artifactId: 'artifact_page', relativePath: 'out/report.html', contentType: 'text/html', sizeBytes: 32,
  sha256: 'fixture_digest', text: null, bytesBase64: null, mediaType: null, unavailableReason: null, ...over
})

/** Canvas 类页面：内容由内联脚本在运行时挂上去，这正是「没有脚本就一片空白」的形态。 */
const PAGE = '<!DOCTYPE html><html><head><title>报表</title></head><body><div id="root"></div>'
  + '<script>document.getElementById("root").textContent = "已挂载";</script>'
  + '<img src="https://example.com/track.png"></body></html>'

const FRAME_PREFIX = `<!doctype html>\n<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_HTML_FRAME_CSP}">\n`

describe('web pages get their own preview kind', () => {
  it('routes .html and .htm to the visual/source pair', () => {
    expect(artifactPreviewKind('out/report.html')).toBe('html')
    expect(artifactPreviewKind('out/report.htm')).toBe('html')
    expect(artifactPreviewKind('out/REPORT.HTML')).toBe('html')
    expect(artifactPreviewKind('out/landing.Htm')).toBe('html')
  })

  it('keeps markdown, plain text and directory look-alikes where they were', () => {
    expect(artifactPreviewKind('out/report.md')).toBe('markdown')
    expect(artifactPreviewKind('out/report.mdx')).toBe('markdown')
    // 末段是 .txt：路径里出现过 .html 目录不算网页。
    expect(artifactPreviewKind('out/report.html/notes.txt')).toBe('text')
    expect(artifactPreviewKind('out/report.pdf')).toBe('text')
    expect(artifactPreviewKind('out/noext')).toBe('text')
    expect(artifactPreviewKind('out/report.htmlx')).toBe('text')
  })

  it('still hands the archived page text to the view, never as media', () => {
    const state = previewStateFromResult(PAYLOAD({ text: PAGE }))
    expect(state).toEqual({ status: 'ready', text: PAGE })
    // 下载走的是同一份归档字节：源码、下载与预览没有第二份正文。
    const download = artifactDownload(state, 'report.html')
    expect(download).toMatchObject({ name: 'report.html', source: 'archived', mediaType: 'text/plain;charset=utf-8' })
    expect(new TextDecoder().decode(download!.bytes)).toBe(PAGE)
  })
})

describe('the visual preview runs scripts but nothing else', () => {
  it('grants allow-scripts and nothing else', () => {
    // Canvas 页面要在运行时挂载界面，脚本这一项是必须的；其余 capability 一律不给。
    expect(ARTIFACT_HTML_FRAME_SANDBOX).toBe('allow-scripts')
    expect(ARTIFACT_HTML_FRAME_SANDBOX.trim().split(/\s+/u)).toEqual(['allow-scripts'])
    for (const token of ['allow-same-origin', 'allow-forms', 'allow-popups', 'allow-modals',
      'allow-top-navigation', 'allow-downloads', 'allow-presentation', 'allow-pointer-lock']) {
      expect(ARTIFACT_HTML_FRAME_SANDBOX).not.toContain(token)
    }
  })

  it('matches the public share frame: inline scripts and styles only, no external resource', () => {
    for (const directive of ["default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline' data:",
      'img-src data: blob:', 'font-src data:', 'media-src data: blob:', "connect-src 'none'",
      "form-action 'none'", "base-uri 'none'"]) {
      expect(ARTIFACT_HTML_FRAME_CSP).toContain(directive)
    }
    // 脚本不能是 none（Canvas 会空白），但也不能 eval 或带任何外部来源。
    expect(ARTIFACT_HTML_FRAME_CSP).not.toContain("script-src 'none'")
    expect(ARTIFACT_HTML_FRAME_CSP).not.toContain("'unsafe-eval'")
    expect(ARTIFACT_HTML_FRAME_CSP).not.toMatch(/https?:|\*/u)
    // `sandbox`/`frame-ancestors` 在 meta 策略里会被忽略，所以这里不写它们，边界只在 iframe 属性上。
    expect(ARTIFACT_HTML_FRAME_CSP).not.toContain('sandbox')
    expect(ARTIFACT_HTML_FRAME_CSP).not.toContain('frame-ancestors')
  })
})

describe('the srcdoc payload is a fixed doctype, the fixed meta, then the untouched bytes', () => {
  it('starts in standards mode and keeps a Canvas page exactly as archived', () => {
    const document = artifactHtmlFrameDocument(PAGE)
    expect(document).toBe(FRAME_PREFIX + PAGE)
    expect(document.startsWith('<!doctype html>')).toBe(true)
    // 固定头之后逐字符保留：内联脚本、外部图片与原件自己的 doctype 都还在原文里，
    // 由 sandbox/CSP 拦，而不是靠删字。
    expect(document.endsWith(PAGE)).toBe(true)
    expect(document.slice(FRAME_PREFIX.length)).toBe(PAGE)
    expect(document).toContain('<script>document.getElementById("root").textContent = "已挂载";</script>')
    expect(document).toContain('<!DOCTYPE html>')
    expect(document.match(/http-equiv/gu)).toHaveLength(1)
  })

  it('adds nothing else: no rewrite, no injection after head, no second document', () => {
    for (const text of ['', 'plain text', '<p>片段</p>', '<html><head></head><body></body></html>',
      '<!DOCTYPE html>\n<html lang="zh-CN"><head><meta charset="utf-8"></head></html>']) {
      expect(artifactHtmlFrameDocument(text)).toBe(FRAME_PREFIX + text)
    }
    expect(artifactHtmlFrameDocument('')).toBe(FRAME_PREFIX)
  })
})

describe('the workspace reference only exists when it is semantically sound', () => {
  it('passes ordinary relative paths through, normalized to forward slashes', () => {
    expect(artifactWorkspaceReference('out/report.html')).toBe('out/report.html')
    expect(artifactWorkspaceReference('out\\report.html')).toBe('out/report.html')
    expect(artifactWorkspaceReference('  out/报告.html  ')).toBe('out/报告.html')
    expect(artifactWorkspaceReference('a/b/c.htm')).toBe('a/b/c.htm')
  })

  it('refuses anything that could leave the workspace or is not a file path', () => {
    for (const reference of ['', '   ', '/etc/passwd', '/out/report.html', 'C:\\out\\report.html',
      'c:out/report.html', '../secret.html', 'out/../secret.html', './out/report.html',
      'out//report.html', 'out/', 'out/report.html\0', 'x'.repeat(4097)]) {
      expect(artifactWorkspaceReference(reference)).toBeNull()
    }
  })
})
