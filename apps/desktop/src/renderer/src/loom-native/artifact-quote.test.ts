import { describe, expect, it } from 'vitest'
import {
  ARTIFACT_ANNOTATION_MIN_SIZE,
  QUOTE_TEXT_MAX,
  artifactAnnotationQuote,
  artifactQuoteAnchor,
  artifactSourceElementSelector,
  locateArtifactElementQuote,
  artifactQuoteMatchesAnchor,
  isArtifactAnnotationQuote,
  normalizeArtifactPoint,
  normalizeArtifactRegion,
  splitQuote,
  withQuote,
  artifactSourceQuoteMatches,
  htmlSourceQuote,
  isArtifactSourceQuote,
  type ArtifactQuote
} from './artifact-quote'

/** 旧端解析器（只认 artifact/version/kind/text/label/selector），用来证明新批注引用仍可读。 */
function oldSplitQuote(message: string) {
  const quote = /^<quote ((?:[a-z]+="[^"]*"\s*)+)>([\s\S]*?)<\/quote>\n?/
  const match = quote.exec(message)
  if (!match) return { quote: null, text: message }
  const unescape = (value: string) => value.replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  const attributes = Object.fromEntries([...match[1].matchAll(/([a-z]+)="([^"]*)"/g)].map(([, key, value]) => [key, unescape(value)]))
  const version = Number(attributes.version)
  if (!attributes.artifact || !Number.isInteger(version) || version < 1 || (attributes.kind !== 'text' && attributes.kind !== 'element')) return { quote: null, text: message }
  return {
    quote: {
      artifactId: attributes.artifact, version, kind: attributes.kind, text: unescape(match[2]),
      ...(attributes.label ? { label: attributes.label } : {}),
      ...(attributes.selector ? { selector: attributes.selector } : {})
    },
    text: message.slice(match[0].length)
  }
}

describe('Mikka artifact quote protocol', () => {
  it('round-trips a quote at the head of a message and keeps user text intact', () => {
    const text = withQuote('请接着改', { artifactId: 'a&1', version: 2, kind: 'text', text: '第一段 <必须核对>\n第二行' })
    expect(text).toContain('<quote artifact="a&amp;1" version="2" kind="text">')
    const parsed = splitQuote(text)
    expect(parsed.quote).toEqual({ artifactId: 'a&1', version: 2, kind: 'text', text: '第一段 <必须核对>\n第二行' })
    expect(parsed.text).toBe('请接着改')
  })

  it('caps quoted text and ignores malformed or embedded quote syntax', () => {
    const long = withQuote('正文', { artifactId: 'a', version: 1, kind: 'text', text: 'x'.repeat(QUOTE_TEXT_MAX + 10) })
    expect(splitQuote(long).quote?.text.length).toBe(QUOTE_TEXT_MAX)
    expect(splitQuote('前置<quote artifact="a" version="1" kind="text">x</quote>\n正文').quote).toBeNull()
    expect(splitQuote('<quote artifact="a" version="0" kind="text">x</quote>\n正文').quote).toBeNull()
  })

  it('keeps an old element quote with its label and selector unchanged', () => {
    const old: ArtifactQuote = {
      artifactId: 'a', version: 1, kind: 'element', text: '卡片', label: '卡片 · 首页', selector: '[data-card="hero"]'
    }
    const parsed = splitQuote(withQuote('改这里', old))
    expect(parsed.quote).toEqual(old)
    expect(parsed.text).toBe('改这里')
  })
})

describe('artifact annotation quotes ride the existing element protocol', () => {
  it('serializes version, normalized region, anchor and file and round-trips them', () => {
    const quote = artifactAnnotationQuote({
      artifactId: 'art-1', version: 2, file: 'out/report.html', text: '请把这里放大',
      region: { x: 10, y: 20, width: 30, height: 40 }
    })
    expect(quote).not.toBeNull()
    expect(quote).toMatchObject({
      artifactId: 'art-1', version: 2, kind: 'element', text: '请把这里放大',
      selector: 'rect:10,20,30,40', file: 'out/report.html',
      anchor: { x: 25, y: 40 }, region: { x: 10, y: 20, width: 30, height: 40 }
    })
    expect(isArtifactAnnotationQuote(quote!)).toBe(true)
    const message = withQuote('请继续', quote)
    expect(message).toContain('kind="element"')
    expect(message).toContain('file="out/report.html"')
    expect(message).toContain('region="10,20,30,40"')
    expect(message).toContain('anchor="25,40"')
    expect(splitQuote(message)).toEqual({ quote, text: '请继续' })
  })

  it('keeps pin-only annotations as point selectors with no fake region', () => {
    const quote = artifactAnnotationQuote({
      artifactId: 'art-1', version: 3, file: 'out/chart.png', text: ' 这里要改 ', anchor: { x: 150, y: -10 }
    })
    expect(quote).toEqual({
      artifactId: 'art-1', version: 3, kind: 'element', text: '这里要改',
      selector: 'point:100,0', file: 'out/chart.png', anchor: { x: 100, y: 0 }
    })
    expect(quote?.region).toBeUndefined()
    expect(splitQuote(withQuote('正文', quote)).quote).toEqual(quote)
  })

  it('stays readable by an old client that only knows artifact/version/kind/text/label/selector', () => {
    const quote = artifactAnnotationQuote({
      artifactId: 'art-1', version: 2, file: 'out/report.html', text: '请把这里放大',
      region: { x: 10, y: 20, width: 30, height: 40 }
    })!
    const message = withQuote('正文', quote)
    expect(oldSplitQuote(message)).toEqual({
      quote: {
        artifactId: 'art-1', version: 2, kind: 'element', text: '请把这里放大', selector: 'rect:10,20,30,40'
      },
      text: '正文'
    })
    // 旧端不认识的新属性必须仍是合法的小写属性名，不能破坏旧正则。
    expect(message).toMatch(/^<quote (?:[a-z]+="[^"]*"\s*)+>/u)
  })

  it('refuses an empty comment or missing identity instead of inventing a quote', () => {
    expect(artifactAnnotationQuote({ artifactId: 'a', version: 1, file: 'out/a.html', text: '   ', anchor: { x: 1, y: 1 } })).toBeNull()
    expect(artifactAnnotationQuote({ artifactId: '', version: 1, file: 'out/a.html', text: '留言', anchor: { x: 1, y: 1 } })).toBeNull()
    expect(artifactAnnotationQuote({ artifactId: 'a', version: 0, file: 'out/a.html', text: '留言', anchor: { x: 1, y: 1 } })).toBeNull()
    expect(artifactAnnotationQuote({ artifactId: 'a', version: 1, file: '', text: '留言', anchor: { x: 1, y: 1 } })).toBeNull()
    expect(artifactAnnotationQuote({ artifactId: 'a', version: 1, file: 'out/a.html', text: '留言' })).toBeNull()
  })
})

describe('HTML source text quotes bind exact original text, version and file', () => {
  const SOURCE = '<p>同一段</p>\n<p>同一段</p>\n<script>const x = "😀"</script>'

  it('serializes UTF-16 offsets and line/column while staying an old text quote', () => {
    const start = SOURCE.lastIndexOf('同一段')
    const quote = htmlSourceQuote({
      artifactId: 'art-1', version: 2, file: 'out/report.html', sourceText: SOURCE,
      start, end: start + 3, text: '同一段'
    })
    expect(quote).toEqual({
      artifactId: 'art-1', version: 2, kind: 'text', text: '同一段', file: 'out/report.html',
      sourceRange: { start, end: start + 3, startLine: 2, startColumn: 4, endLine: 2, endColumn: 7 }
    })
    expect(isArtifactSourceQuote(quote!)).toBe(true)
    const message = withQuote('请改这里', quote)
    expect(message).toContain('kind="text"')
    expect(message).toContain('file="out/report.html"')
    expect(message).toContain(`range="${start}:${start + 3}:2:4:2:7"`)
    expect(splitQuote(message)).toEqual({ quote, text: '请改这里' })
    // 旧端只认 artifact/version/kind，新属性按未知属性忽略，原选文仍可读。
    expect(oldSplitQuote(message)).toEqual({
      quote: { artifactId: 'art-1', version: 2, kind: 'text', text: '同一段' }, text: '请改这里'
    })
    expect(artifactSourceQuoteMatches(quote!, { artifactId: 'art-1', version: 2, file: 'out/report.html', sourceText: SOURCE })).toBe(true)
    expect(artifactSourceQuoteMatches(quote!, { artifactId: 'art-1', version: 3, file: 'out/report.html', sourceText: SOURCE })).toBe(false)
    expect(artifactSourceQuoteMatches(quote!, { artifactId: 'art-1', version: 2, file: 'out/other.html', sourceText: SOURCE })).toBe(false)
    expect(artifactSourceQuoteMatches(quote!, { artifactId: 'art-1', version: 2, file: 'out/report.html', sourceText: SOURCE.replace('同一段', '变了') })).toBe(false)
    // 只把正文和偏移改一致并不能冒充：行列必须与原文实际位置相符。
    expect(artifactSourceQuoteMatches(quote!, { artifactId: 'art-1', version: 2, file: 'out/report.html', sourceText: SOURCE.replace(/\n/g, ' ') })).toBe(false)
  })

  it('refuses mismatched slices, missing file, bad offsets or over-limit text', () => {
    const start = SOURCE.lastIndexOf('同一段')
    expect(htmlSourceQuote({ artifactId: 'a', version: 1, file: 'out/a.html', sourceText: SOURCE, start, end: start + 3, text: '不同文' })).toBeNull()
    expect(htmlSourceQuote({ artifactId: 'a', version: 1, file: '', sourceText: SOURCE, start, end: start + 3, text: '同一段' })).toBeNull()
    expect(htmlSourceQuote({ artifactId: 'a', version: 0, file: 'out/a.html', sourceText: SOURCE, start, end: start + 3, text: '同一段' })).toBeNull()
    expect(htmlSourceQuote({ artifactId: 'a', version: 1, file: 'out/a.html', sourceText: SOURCE, start: -1, end: 2, text: '同一' })).toBeNull()
    expect(htmlSourceQuote({ artifactId: 'a', version: 1, file: 'out/a.html', sourceText: SOURCE, start, end: start + 3, text: ' '.repeat(3) })).toBeNull()
    const long = 'x'.repeat(QUOTE_TEXT_MAX + 1)
    expect(htmlSourceQuote({ artifactId: 'a', version: 1, file: 'out/a.html', sourceText: long, start: 0, end: long.length, text: long })).toBeNull()
  })

  it('keeps old text quotes, selectors and malformed source ranges intact', () => {
    const old: ArtifactQuote = { artifactId: 'a', version: 1, kind: 'text', text: '核对首页截图' }
    expect(splitQuote(withQuote('请继续', old)).quote).toEqual(old)
    expect(isArtifactSourceQuote(old)).toBe(false)
    // 旧文本引用即使带 file 但没有 range，也保持原样，不凭空补位置。
    const oldFile: ArtifactQuote = { ...old, file: 'out/a.html' }
    expect(splitQuote(withQuote('正文', oldFile)).quote).toEqual(oldFile)
    // 不匹配的 range 属性按未知属性忽略，不把旧引用变错。
    const malformed = splitQuote('<quote artifact="a" version="1" kind="text" file="out/a.html" range="1:9:1:2:1:10">短</quote>\n正文')
    expect(malformed.quote).toEqual({ artifactId: 'a', version: 1, kind: 'text', text: '短', file: 'out/a.html' })
    const element = artifactAnnotationQuote({ artifactId: 'a', version: 1, file: 'out/a.html', text: '留言', anchor: { x: 1, y: 1 } })
    expect(splitQuote(withQuote('正文', element)).quote).toEqual(element)
  })
})

describe('HTML element anchors ride on existing source text quotes and fall back safely', () => {
  const SOURCE = '<main>\n<section id="hero"><p>标题说明</p></section>\n</main>'

  it('attaches #id only when the selection lies inside a unique explicit id element', () => {
    const start = SOURCE.indexOf('标题说明')
    const quote = htmlSourceQuote({ artifactId: 'art-1', version: 2, file: 'out/report.html', sourceText: SOURCE, start, end: start + 4, text: '标题说明' })!
    expect(quote.selector).toBe('#hero')
    expect(quote.kind).toBe('text')
    expect(artifactSourceElementSelector(quote)).toBe('#hero')
    const message = withQuote('请改', quote)
    expect(message).toContain('selector="#hero"')
    expect(splitQuote(message).quote).toEqual(quote)
    const target = { artifactId: 'art-1', version: 2, file: 'out/report.html', sourceText: SOURCE }
    expect(locateArtifactElementQuote(quote, target)).toMatchObject({ id: 'hero', selector: '#hero' })
    expect(locateArtifactElementQuote(quote, { ...target, version: 3 })).toBeNull()
    expect(locateArtifactElementQuote(quote, { ...target, file: 'out/other.html' })).toBeNull()
  })

  it('omits the element selector for ambiguous ids, comments and script strings', () => {
    const cases = [
      '<section id="hero">一</section><section id="hero">二</section>',
      '<!-- <section id="hero">注释</section> -->',
      '<script>const x = \'<section id="hero">脚本</section>\'</script>'
    ]
    for (const source of cases) {
      const start = source.indexOf('hero') + 2
      const quote = htmlSourceQuote({ artifactId: 'art-1', version: 1, file: 'out/a.html', sourceText: source, start, end: start + 2, text: source.slice(start, start + 2) })!
      expect(quote.selector).toBeUndefined()
      expect(artifactSourceElementSelector(quote)).toBeNull()
      expect(locateArtifactElementQuote(quote, { artifactId: 'art-1', version: 1, file: 'out/a.html', sourceText: source })).toBeNull()
    }
  })
})

describe('annotation geometry normalization and anchor validation', () => {
  it('clamps out-of-bounds points and keeps region size inside 0-100', () => {
    expect(normalizeArtifactPoint({ x: -5, y: 120 })).toEqual({ x: 0, y: 100 })
    expect(normalizeArtifactPoint({ x: Number.NaN, y: 10 })).toBeNull()
    expect(normalizeArtifactRegion({ x: -20, y: 80, width: 150, height: 30 })).toEqual({ x: 0, y: 70, width: 100, height: 30 })
    expect(normalizeArtifactRegion({ x: 95, y: 95, width: 20, height: 20 })).toEqual({ x: 80, y: 80, width: 20, height: 20 })
    expect(normalizeArtifactRegion({ x: 0, y: 0, width: 0, height: 10 })).toBeNull()
    expect(normalizeArtifactRegion({ x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 10 })).toBeNull()
    expect(ARTIFACT_ANNOTATION_MIN_SIZE).toBeGreaterThan(0)
  })

  it('derives geometry from rect:/point: selectors and ignores malformed optional attributes', () => {
    const rect = splitQuote('<quote artifact="a" version="3" kind="element" selector="rect:10,20,30,40">留言</quote>\n正文')
    expect(rect.quote).toMatchObject({
      artifactId: 'a', version: 3, kind: 'element', text: '留言',
      selector: 'rect:10,20,30,40',
      region: { x: 10, y: 20, width: 30, height: 40 },
      anchor: { x: 25, y: 40 }
    })
    const point = splitQuote('<quote artifact="a" version="3" kind="element" selector="point:12,34">留言</quote>\n正文')
    expect(point.quote).toMatchObject({ anchor: { x: 12, y: 34 }, selector: 'point:12,34' })
    expect(point.quote?.region).toBeUndefined()

    const malformed = splitQuote('<quote artifact="a" version="1" kind="element" selector=".card" region="bad" anchor="NaN,20">文字</quote>\n正文')
    expect(malformed.quote).toEqual({ artifactId: 'a', version: 1, kind: 'element', text: '文字', selector: '.card' })
  })

  it('binds an anchor to the exact artifact, version and file', () => {
    const quote = artifactAnnotationQuote({
      artifactId: 'art-1', version: 2, file: 'out/report.html', text: '留言',
      region: { x: 10, y: 20, width: 30, height: 40 }
    })!
    expect(artifactQuoteAnchor(quote)).toEqual({
      file: 'out/report.html', version: 2, anchor: { x: 25, y: 40 }, region: { x: 10, y: 20, width: 30, height: 40 }
    })
    expect(artifactQuoteMatchesAnchor(quote, { artifactId: 'art-1', version: 2, file: 'out/report.html' })).toBe(true)
    expect(artifactQuoteMatchesAnchor(quote, { artifactId: 'art-1', version: 3, file: 'out/report.html' })).toBe(false)
    expect(artifactQuoteMatchesAnchor(quote, { artifactId: 'art-1', version: 2, file: 'out/other.html' })).toBe(false)
    expect(artifactQuoteMatchesAnchor(quote, { artifactId: 'art-2', version: 2, file: 'out/report.html' })).toBe(false)
    expect(artifactQuoteAnchor({ artifactId: 'a', version: 1, kind: 'text', text: 'x' })).toBeNull()
  })

  it('keeps ordinary CSS selectors like rect:focus as element quotes and preserves fileless numeric rect quotes', () => {
    const css: ArtifactQuote = {
      artifactId: 'a', version: 1, kind: 'element', text: '聚焦卡片', label: '卡片', selector: 'rect:focus'
    }
    expect(isArtifactAnnotationQuote(css)).toBe(false)
    const parsedCss = splitQuote(withQuote('正文', css))
    expect(parsedCss.quote).toEqual(css)
    expect(parsedCss.quote?.region).toBeUndefined()

    const numeric = splitQuote('<quote artifact="a" version="2" kind="element" selector="rect:10,20,30,40">旧数字框</quote>\n正文')
    expect(numeric.quote).toMatchObject({
      selector: 'rect:10,20,30,40', region: { x: 10, y: 20, width: 30, height: 40 }, anchor: { x: 25, y: 40 }
    })
    expect(isArtifactAnnotationQuote(numeric.quote!)).toBe(true)
    expect(isArtifactAnnotationQuote({ artifactId: 'a', version: 1, kind: 'element', text: 'x', selector: 'rect:10,20,NaN,40' })).toBe(false)
    expect(isArtifactAnnotationQuote({ artifactId: 'a', version: 1, kind: 'element', text: 'x', selector: 'rect:10,20,0,40' })).toBe(false)
  })
})
