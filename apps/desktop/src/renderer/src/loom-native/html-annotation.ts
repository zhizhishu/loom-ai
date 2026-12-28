// HTML 成果源码视图的精确选文定位。只读取真实 DOM Range 与归档源码原文，
// 不解析 HTML、不进入 iframe、不估算外框；偏移一律按 JS 字符串的 UTF-16 码元。

export interface ArtifactSourceRange {
  /** 原选文起点（含），相对归档源码的 UTF-16 偏移。 */
  start: number
  /** 原选文终点（不含），相对归档源码的 UTF-16 偏移。 */
  end: number
  /** 起点行号，从 1 开始。 */
  startLine: number
  /** 起点列号（UTF-16 码元），从 1 开始。 */
  startColumn: number
  /** 终点行号，从 1 开始。 */
  endLine: number
  /** 终点列号（UTF-16 码元），从 1 开始。 */
  endColumn: number
}

export type HtmlSourceSelectionFailure = 'unavailable' | 'collapsed' | 'outside' | 'mismatch' | 'blank' | 'too_long'

export type HtmlSourceSelectionResult =
  | { ok: true; range: ArtifactSourceRange; text: string }
  | { ok: false; reason: HtmlSourceSelectionFailure }

/** 与引用协议文本上限一致，避免截断后偏移与选中原文对不上。 */
export const HTML_SOURCE_QUOTE_MAX = 2000

export interface SourceLineColumn {
  line: number
  column: number
}

/** UTF-16 偏移 → 1 起始的行列；CRLF 作为一个换行，列按 UTF-16 码元计数。 */
export function sourceLineColumnAt(text: string, offset: number): SourceLineColumn | null {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return null
  let line = 1
  let column = 1
  for (let index = 0; index < offset; index += 1) {
    const code = text.charCodeAt(index)
    if (code === 10) {
      line += 1
      column = 1
    } else if (code === 13) {
      if (text.charCodeAt(index + 1) === 10) column += 1
      else {
        line += 1
        column = 1
      }
    } else column += 1
  }
  return { line, column }
}

/** 从原文偏移计算完整位置；区间非法或为空返回 null。 */
export function sourceRangeAt(text: string, start: number, end: number): ArtifactSourceRange | null {
  if (typeof text !== 'string' || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null
  if (start < 0 || end <= start || end > text.length) return null
  const from = sourceLineColumnAt(text, start)
  const to = sourceLineColumnAt(text, end)
  if (from === null || to === null) return null
  return {
    start, end,
    startLine: from.line, startColumn: from.column,
    endLine: to.line, endColumn: to.column
  }
}

const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value)

export function isArtifactSourceRange(value: unknown): value is ArtifactSourceRange {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Partial<ArtifactSourceRange>
  if (![row.start, row.end, row.startLine, row.startColumn, row.endLine, row.endColumn].every(integer)) return false
  if (row.start! < 0 || row.end! <= row.start!) return false
  if (row.startLine! < 1 || row.startColumn! < 1 || row.endLine! < 1 || row.endColumn! < 1) return false
  if (row.endLine! < row.startLine!) return false
  if (row.endLine === row.startLine && row.endColumn! <= row.startColumn!) return false
  return true
}

export function artifactSourceRangeValue(range: ArtifactSourceRange): string {
  return `${range.start}:${range.end}:${range.startLine}:${range.startColumn}:${range.endLine}:${range.endColumn}`
}

/** 解析引用属性里的源码位置；格式或范围不成立返回 null，旧引用不受影响。 */
export function parseArtifactSourceRange(value: string | undefined | null): ArtifactSourceRange | null {
  if (!value) return null
  const match = /^(\d+):(\d+):(\d+):(\d+):(\d+):(\d+)$/u.exec(value.trim())
  if (!match) return null
  const range: ArtifactSourceRange = {
    start: Number(match[1]), end: Number(match[2]),
    startLine: Number(match[3]), startColumn: Number(match[4]),
    endLine: Number(match[5]), endColumn: Number(match[6])
  }
  return isArtifactSourceRange(range) ? range : null
}

function boundaryOffset(root: Element, container: Node, offset: number): number | null {
  if (!root.contains(container)) return null
  const doc = root.ownerDocument
  if (!doc) return null
  try {
    const prefix = doc.createRange()
    prefix.selectNodeContents(root)
    prefix.setEnd(container, offset)
    return prefix.toString().length
  } catch {
    return null
  }
}

/**
 * 把当前真实 Selection 的 Range 定位成归档源码偏移/行列。
 * 必须由同一个源码根节点、同一份当前原文和真实 Range 共同证明；重复文本、旧节点、
 * 过期预览或空白选区都会被拒绝，绝不退回 indexOf 猜位置。
 */
export function readArtifactSourceSelection(
  root: Element | null,
  sourceText: string,
  selection: Selection | null
): HtmlSourceSelectionResult {
  if (root === null || selection === null || selection.rangeCount !== 1) return { ok: false, reason: 'unavailable' }
  let range: Range
  try {
    range = selection.getRangeAt(0)
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
  if (range.collapsed) return { ok: false, reason: 'collapsed' }
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)
    || !root.contains(range.commonAncestorContainer)) return { ok: false, reason: 'outside' }
  // 预览正文已换代而界面还没换过来时，DOM 与当前归档文本不一致，不能引用。
  if (root.textContent !== sourceText) return { ok: false, reason: 'mismatch' }
  const start = boundaryOffset(root, range.startContainer, range.startOffset)
  const end = boundaryOffset(root, range.endContainer, range.endOffset)
  if (start === null || end === null || start < 0 || end <= start || end > sourceText.length) return { ok: false, reason: 'outside' }
  let text: string
  try {
    text = range.toString()
  } catch {
    return { ok: false, reason: 'unavailable' }
  }
  if (sourceText.slice(start, end) !== text) return { ok: false, reason: 'mismatch' }
  if (text.trim() === '') return { ok: false, reason: 'blank' }
  if (text.length > HTML_SOURCE_QUOTE_MAX) return { ok: false, reason: 'too_long' }
  const located = sourceRangeAt(sourceText, start, end)
  if (located === null) return { ok: false, reason: 'outside' }
  return { ok: true, range: located, text }
}
