import { describe, expect, it } from 'vitest'
import {
  HTML_ELEMENT_ANCHOR_MAX_TAG,
  htmlElementAnchorMatches,
  locateHtmlElementAnchor,
  parseHtmlElementAnchorSelector,
  readHtmlElementAnchor
} from './html-element-anchor'
import { sourceRangeAt } from './html-annotation'

const UNIQUE = '<main>\n<section id="hero-card" class="card"><h1>标题</h1><p>说明</p></section>\n<aside id="two">旁注</aside>\n</main>'
const DUP = UNIQUE + '\n<div id="hero-card">第二个</div>'
const AMBIGUOUS = '<div>\n  <!-- <p id="ghost">注释</p> -->\n  <script>const s = \'<div id="fake">脚本</div>\'</script>\n  <p>正文</p>\n</div>'

const slice = (source: string, needle: string, from = 0): { start: number; end: number } => {
  const start = source.indexOf(needle, from)
  expect(start).toBeGreaterThanOrEqual(0)
  return { start, end: start + needle.length }
}

describe('HTML explicit element id anchors', () => {
  it('locates only a unique explicit id element and its exact start tag / range', () => {
    const selection = slice(UNIQUE, '说明')
    const anchor = readHtmlElementAnchor(UNIQUE, selection)
    expect(anchor).toMatchObject({ id: 'hero-card', tag: 'section', selector: '#hero-card' })
    expect(anchor!.startTag).toMatchObject({ start: UNIQUE.indexOf('<section'), end: UNIQUE.indexOf('>', UNIQUE.indexOf('<section')) + 1 })
    expect(UNIQUE.slice(anchor!.range.start, anchor!.range.end)).toBe('<section id="hero-card" class="card"><h1>标题</h1><p>说明</p></section>')
    expect(locateHtmlElementAnchor(UNIQUE, '#hero-card')).toEqual(anchor)
    // 同一个 id 在另一处再出现就退化：不标元素。
    expect(readHtmlElementAnchor(DUP, slice(DUP, '说明'))).toBeNull()
    expect(locateHtmlElementAnchor(DUP, '#hero-card')).toBeNull()
    const conflict = UNIQUE + '<p id="hero-card" id="other">重复</p>'
    expect(readHtmlElementAnchor(conflict, selection)).toBeNull()
  })

  it('never anchors comments, script strings, duplicate or ambiguous ids', () => {
    expect(readHtmlElementAnchor(AMBIGUOUS, slice(AMBIGUOUS, '注释'))).toBeNull()
    expect(readHtmlElementAnchor(AMBIGUOUS, slice(AMBIGUOUS, '脚本'))).toBeNull()
    expect(readHtmlElementAnchor(AMBIGUOUS, slice(AMBIGUOUS, '正文'))).toBeNull()
    expect(locateHtmlElementAnchor(AMBIGUOUS, '#ghost')).toBeNull()
    expect(locateHtmlElementAnchor(AMBIGUOUS, '#fake')).toBeNull()
    expect(readHtmlElementAnchor(UNIQUE, { start: 0, end: 3 })).toBeNull()
    expect(parseHtmlElementAnchorSelector('div.card')).toBeNull()
    expect(parseHtmlElementAnchorSelector('#hero.card')).toBeNull()
    expect(parseHtmlElementAnchorSelector('#')).toBeNull()
  })

  it('refuses template bodies, style bodies, script tags, entity ids and unclosed elements', () => {
    const template = '<template><div id="tpl"><p>模板内容</p></div></template><p id="real">正文</p>'
    expect(readHtmlElementAnchor(template, slice(template, '模板内容'))).toBeNull()
    expect(locateHtmlElementAnchor(template, '#tpl')).toBeNull()
    expect(readHtmlElementAnchor(template, slice(template, '正文'))?.id).toBe('real')
    const nested = '<template><template><p id="inner">内</p></template><p id="after">外</p></template>'
    expect(locateHtmlElementAnchor(nested, '#inner')).toBeNull()
    const style = '<style id="st">.x{color:red}</style>'
    expect(readHtmlElementAnchor(style, slice(style, 'color'))).toBeNull()
    expect(readHtmlElementAnchor(style, slice(style, '<style'))).toBeNull()
    expect(locateHtmlElementAnchor(style, '#st')).toBeNull()
    const script = '<script id="sc">var a = 1</script>'
    expect(readHtmlElementAnchor(script, slice(script, '<script'))).toBeNull()
    expect(locateHtmlElementAnchor(script, '#sc')).toBeNull()
    const entity = '<div id="a&amp;b">实体</div><div id="x&#46;y">数字</div>'
    expect(readHtmlElementAnchor(entity, slice(entity, '实体'))).toBeNull()
    expect(readHtmlElementAnchor(entity, slice(entity, '数字'))).toBeNull()
    const unclosed = '<div id="open"><p>未闭合</p>'
    expect(readHtmlElementAnchor(unclosed, slice(unclosed, '未闭合'))).toBeNull()
    expect(locateHtmlElementAnchor(unclosed, '#open')).toBeNull()
    const cross = '<div id="outer"><p id="inner">交叉</div>'
    expect(readHtmlElementAnchor(cross, slice(cross, '交叉'))).toBeNull()
    expect(locateHtmlElementAnchor(cross, '#inner')).toBeNull()
    const slash = '<div id="self"/>文本'
    expect(readHtmlElementAnchor(slash, slice(slash, '<div'))).toBeNull()
  })

  it('does not replay a forged ancestor id over blocked source text', () => {
    const source = '<section id="hero"><!--注释--><script>"脚本"</script><template>模板</template>正文</section>'
    for (const text of ['注释', '脚本', '模板']) {
      const { start, end } = slice(source, text)
      const range = sourceRangeAt(source, start, end)!
      expect(readHtmlElementAnchor(source, range)).toBeNull()
      expect(htmlElementAnchorMatches(source, '#hero', range, text)).toBeNull()
    }
    const { start, end } = slice(source, '正文')
    expect(htmlElementAnchorMatches(source, '#hero', sourceRangeAt(source, start, end)!, '正文')?.id).toBe('hero')
  })

  it('rejects oversized start tags, malformed ranges and stale line/column', () => {
    const padded = `<div id="big" ${'data-x="1" '.repeat(60)}>内容</div>`
    expect(readHtmlElementAnchor(padded, slice(padded, '内容'))).toBeNull()
    expect(locateHtmlElementAnchor(padded, '#big')).toBeNull()
    expect(HTML_ELEMENT_ANCHOR_MAX_TAG).toBeLessThan(600)
    const selection = slice(UNIQUE, '说明')
    const range = sourceRangeAt(UNIQUE, selection.start, selection.end)!
    expect(htmlElementAnchorMatches(UNIQUE, '#hero-card', range, '说明')).not.toBeNull()
    // 声明位置与原文实际行列不符，或正文切片不符，都必须拒绝。
    expect(htmlElementAnchorMatches(UNIQUE, '#hero-card', { ...range, startColumn: range.startColumn + 1 }, '说明')).toBeNull()
    expect(htmlElementAnchorMatches(UNIQUE, '#hero-card', range, '不同')).toBeNull()
    expect(htmlElementAnchorMatches(UNIQUE, '#two', range, '说明')).toBeNull()
  })
})
