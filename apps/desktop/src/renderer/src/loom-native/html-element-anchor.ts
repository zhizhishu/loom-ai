// 静态 HTML 源码里的显式元素 id 锚点：只做轻量词法扫描，不解析/序列化 DOM、不猜偏移。
// 只接受全文唯一、非注释、非脚本/样式原始文本、长度有界的显式 id 起始标签。
import { sourceRangeAt, type ArtifactSourceRange } from './html-annotation'

export const HTML_ELEMENT_ANCHOR_MAX_TAG = 512
export const HTML_ELEMENT_ANCHOR_MAX_SPAN = 8192
const ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'
])
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title'])

export interface HtmlElementAnchor {
  id: string
  /** 小写标签名。 */
  tag: string
  /** 既有引用协议里的 selector 型标记，如 `#hero`。 */
  selector: string
  /** 起始标签在原文里的精确区间。 */
  startTag: ArtifactSourceRange
  /** 整个元素（起始标签到闭合标签）的区间；未闭合、超长或畸形时不产出锚点。 */
  range: ArtifactSourceRange
}

interface StartToken {
  kind: 'start'
  tag: string
  start: number
  end: number
  selfClosing: boolean
  id: string | null
  idConflict: boolean
}

interface EndToken { kind: 'end'; tag: string; start: number; end: number }

type Token = StartToken | EndToken

interface Entry { token: StartToken; closeStart: number; closeEnd: number; complete: boolean }

interface Scan {
  tokens: Token[]
  entries: Entry[]
  counts: Map<string, number>
  blocked: Array<{ start: number; end: number }>
}

function findTagEnd(source: string, from: number): number {
  let quote: string | null = null
  for (let i = from; i < source.length; i += 1) {
    const ch = source[i]
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '>') return i
  }
  return -1
}

/** 只读起始标签的属性名/值，遇到未闭合引号或畸形标签返回 null（保守拒绝）。 */
function parseStart(source: string, lt: number, gt: number): StartToken | null {
  const match = /^<([A-Za-z][A-Za-z0-9:-]*)/.exec(source.slice(lt, gt + 1))
  if (!match) return null
  const tag = match[1].toLowerCase()
  const afterName = lt + 1 + match[1].length
  const sep = source[afterName]
  if (sep === undefined || !/[\s/>]/.test(sep)) return null
  const raw = source.slice(lt, gt + 1)
  const selfClosing = /\/\s*>$/.test(raw)
  let id: string | null = null
  let idCount = 0
  let i = afterName
  while (i < gt) {
    const ch = source[i]
    if (/\s/.test(ch)) { i += 1; continue }
    if (ch === '/') { i += 1; continue }
    if (ch === '=') return null
    const nameStart = i
    while (i < gt && !/[\s=/>]/.test(source[i])) i += 1
    const name = source.slice(nameStart, i).toLowerCase()
    if (name === '') { i += 1; continue }
    while (i < gt && /\s/.test(source[i])) i += 1
    let value: string | null = null
    if (source[i] === '=') {
      i += 1
      while (i < gt && /\s/.test(source[i])) i += 1
      if (i >= gt) return null
      const quote = source[i]
      if (quote === '"' || quote === "'") {
        const valueStart = i + 1
        i += 1
        let valueEnd = -1
        while (i < gt) {
          if (source[i] === quote) { valueEnd = i; break }
          i += 1
        }
        if (valueEnd < 0) return null
        value = source.slice(valueStart, valueEnd)
        i = valueEnd + 1
      } else {
        const valueStart = i
        while (i < gt && !/[\s>]/.test(source[i])) i += 1
        value = source.slice(valueStart, i)
      }
    }
    if (name === 'id') {
      idCount += 1
      if (idCount === 1) id = value
    }
  }
  return { kind: 'start', tag, start: lt, end: gt + 1, selfClosing, id, idConflict: idCount > 1 }
}

function findRawClose(source: string, tag: string, from: number): number {
  let search = from
  while (search < source.length) {
    const index = source.indexOf('</', search)
    if (index < 0) return -1
    const match = /^<\/([A-Za-z][A-Za-z0-9:-]*)/.exec(source.slice(index))
    if (match && match[1].toLowerCase() === tag) {
      const after = source[index + 2 + match[1].length]
      if (after === undefined || after === '>' || after === '/' || /\s/.test(after)) return index
    }
    search = index + 2
  }
  return -1
}

function scanHtml(source: string): Scan {
  const tokens: Token[] = []
  const blocked: Array<{ start: number; end: number }> = []
  const counts = new Map<string, number>()
  let templateStart = -1
  let templateDepth = 0
  let i = 0
  while (i < source.length) {
    const lt = source.indexOf('<', i)
    if (lt < 0) break
    if (source.startsWith('<!--', lt)) {
      const close = source.indexOf('-->', lt + 4)
      const end = close < 0 ? source.length : close + 3
      if (templateDepth === 0) blocked.push({ start: lt, end })
      i = end
      if (close < 0) break
      continue
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const close = source.indexOf(']]>', lt + 9)
      const end = close < 0 ? source.length : close + 3
      if (templateDepth === 0) blocked.push({ start: lt, end })
      i = end
      if (close < 0) break
      continue
    }
    if (source.startsWith('<!', lt) || source.startsWith('<?', lt)) {
      const gt = findTagEnd(source, lt + 2)
      const end = gt < 0 ? source.length : gt + 1
      if (templateDepth === 0) blocked.push({ start: lt, end })
      i = end
      if (gt < 0) break
      continue
    }
    const endTag = source[lt + 1] === '/'
    const match = /^<(\/?)([A-Za-z][A-Za-z0-9:-]*)/.exec(source.slice(lt, lt + 64))
    if (!match) { i = lt + 1; continue }
    const tag = match[2].toLowerCase()
    const nameEnd = lt + 1 + match[1].length + match[2].length
    const next = source[nameEnd]
    // 只接受文件名后紧跟空白、`>` 或 `/` 的真实标签，避免 <divx> 之类误认。
    if (next !== undefined && !/[\s/>]/.test(next)) { i = lt + 1; continue }
    const gt = findTagEnd(source, nameEnd)
    if (gt < 0) {
      if (templateDepth === 0) blocked.push({ start: lt, end: source.length })
      else if (templateStart >= 0) blocked.push({ start: templateStart, end: source.length })
      i = source.length
      templateDepth = 0
      break
    }
    const selfClosing = endTag ? false : /\/\s*>$/.test(source.slice(lt, gt + 1))
    i = gt + 1
    if (endTag) {
      if (templateDepth > 0) {
        if (tag === 'template') {
          templateDepth -= 1
          if (templateDepth === 0) { blocked.push({ start: templateStart, end: i }); templateStart = -1 }
        }
        continue
      }
      tokens.push({ kind: 'end', tag, start: lt, end: i })
      continue
    }
    if (tag === 'template' && (templateDepth > 0 || !selfClosing)) {
      if (templateDepth === 0) templateStart = lt
      if (!selfClosing) templateDepth += 1
      else if (templateDepth === 0) blocked.push({ start: lt, end: i })
      continue
    }
    if (templateDepth > 0) {
      if (!selfClosing && RAW_TEXT_TAGS.has(tag)) {
        const close = findRawClose(source, tag, i)
        if (close < 0) { blocked.push({ start: templateStart, end: source.length }); templateDepth = 0; templateStart = -1; break }
        i = close
      }
      continue
    }
    const start = parseStart(source, lt, gt)
    if (start === null) { blocked.push({ start: lt, end: i }); continue }
    tokens.push(start)
    if (start.id !== null) counts.set(start.id, (counts.get(start.id) ?? 0) + 1)
    if (!start.selfClosing && RAW_TEXT_TAGS.has(start.tag)) {
      const close = findRawClose(source, start.tag, i)
      const contentEnd = close < 0 ? source.length : close
      blocked.push({ start: i, end: contentEnd })
      i = contentEnd
    }
  }
  if (templateDepth > 0 && templateStart >= 0) blocked.push({ start: templateStart, end: source.length })
  const stack: Entry[] = []
  const entries: Entry[] = []
  for (const token of tokens) {
    if (token.kind === 'start') {
      if (token.selfClosing || VOID_TAGS.has(token.tag)) continue
      const entry: Entry = { token, closeStart: source.length, closeEnd: source.length, complete: false }
      entries.push(entry)
      stack.push(entry)
    } else {
      let index = -1
      for (let j = stack.length - 1; j >= 0; j -= 1) {
        if (stack[j].token.tag === token.tag) { index = j; break }
      }
      if (index >= 0) {
        // 交叉/未闭合嵌套按歧义处理：不给被隐式闭合或错配的标签发锚点。
        if (index === stack.length - 1) {
          const target = stack[index]
          target.closeStart = token.start
          target.closeEnd = token.end
          target.complete = true
        }
        stack.length = index
      }
    }
  }
  return { tokens, entries, counts, blocked }
}

function anchorOf(source: string, entry: Entry, counts: Map<string, number>): HtmlElementAnchor | null {
  const token = entry.token
  if (RAW_TEXT_TAGS.has(token.tag)) return null
  if (token.id === null || token.idConflict || !ID_PATTERN.test(token.id)) return null
  if (counts.get(token.id) !== 1) return null
  if (!entry.complete) return null
  if (token.end - token.start > HTML_ELEMENT_ANCHOR_MAX_TAG) return null
  if (entry.closeEnd - token.start > HTML_ELEMENT_ANCHOR_MAX_SPAN) return null
  const startTag = sourceRangeAt(source, token.start, token.end)
  const range = sourceRangeAt(source, token.start, entry.closeEnd)
  if (startTag === null || range === null) return null
  return { id: token.id, tag: token.tag, selector: `#${token.id}`, startTag, range }
}

/** 解析既有 selector 字段里的元素锚点标记；只认保守的 `#id` 字符集。 */
export function parseHtmlElementAnchorSelector(selector: string | undefined | null): string | null {
  if (typeof selector !== 'string') return null
  const trimmed = selector.trim()
  if (!trimmed.startsWith('#')) return null
  const id = trimmed.slice(1)
  return ID_PATTERN.test(id) ? id : null
}

/**
 * 从真实源码选区找最近的、唯一直属的显式 id 元素起始标签。
 * 选区落在注释、脚本/样式字符串、其它标签内部、重复 id 或超长元素里都返回 null（退回原选文）。
 */
export function readHtmlElementAnchor(
  sourceText: string,
  selection: { start: number; end: number }
): HtmlElementAnchor | null {
  if (typeof sourceText !== 'string') return null
  const { start, end } = selection
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
  if (start < 0 || end <= start || end > sourceText.length) return null
  const scan = scanHtml(sourceText)
  for (const block of scan.blocked) {
    if (start < block.end && end > block.start) return null
  }
  const covering = scan.tokens.find(token => token.start <= start && start < token.end) ?? null
  if (covering !== null) {
    if (covering.kind !== 'start' || covering.idConflict || covering.id === null || end > covering.end) return null
    const full = scan.entries.find(entry => entry.token === covering)
    const entry: Entry = full ?? {
      token: covering, closeStart: covering.end, closeEnd: covering.end,
      complete: VOID_TAGS.has(covering.tag)
    }
    return anchorOf(sourceText, entry, scan.counts)
  }
  let chosen: Entry | null = null
  for (const entry of scan.entries) {
    if (entry.token.id === null) continue
    if (entry.token.end <= start && end <= entry.closeStart) {
      if (chosen === null || entry.token.start > chosen.token.start) chosen = entry
    }
  }
  if (chosen === null) return null
  return anchorOf(sourceText, chosen, scan.counts)
}

/** 在当前原文里按 `#id` 唯一定位元素起始标签；重复/缺失/注释脚本内均返回 null。 */
export function locateHtmlElementAnchor(sourceText: string, selector: string | undefined | null): HtmlElementAnchor | null {
  if (typeof sourceText !== 'string') return null
  const id = parseHtmlElementAnchorSelector(selector)
  if (id === null) return null
  const scan = scanHtml(sourceText)
  if (scan.counts.get(id) !== 1) return null
  const matches = scan.entries.filter(entry => entry.token.id === id && !entry.token.idConflict)
  if (matches.length !== 1) return null
  return anchorOf(sourceText, matches[0], scan.counts)
}

/**
 * 校验元素锚点仍唯一存在，且给定源码区间完全落在该元素内、原文切片与行列一致。
 * 成功返回当前重新定位到的锚点；不成立返回 null，由调用方退回原选文。
 */
export function htmlElementAnchorMatches(
  sourceText: string,
  selector: string | undefined | null,
  range: ArtifactSourceRange,
  text: string
): HtmlElementAnchor | null {
  const id = parseHtmlElementAnchorSelector(selector)
  if (id === null || sourceText.slice(range.start, range.end) !== text) return null
  // 回看与首次引用共用选区判定：仅在祖先元素的首尾之间，不代表选文不在脚本、注释或模板里。
  const anchor = readHtmlElementAnchor(sourceText, range)
  if (!anchor || anchor.id !== id) return null
  const recomputed = sourceRangeAt(sourceText, range.start, range.end)
  if (recomputed === null) return null
  if (recomputed.startLine !== range.startLine || recomputed.startColumn !== range.startColumn
    || recomputed.endLine !== range.endLine || recomputed.endColumn !== range.endColumn) return null
  return anchor
}
