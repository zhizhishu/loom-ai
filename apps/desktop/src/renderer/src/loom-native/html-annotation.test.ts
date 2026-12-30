// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest'
import {
  HTML_SOURCE_QUOTE_MAX,
  artifactSourceRangeValue,
  parseArtifactSourceRange,
  readArtifactSourceSelection,
  sourceLineColumnAt,
  sourceRangeAt
} from './html-annotation'

const SOURCE = '<div>同一段</div>\r\n<p>同一段</p>\n<script>const emoji = "😀同一段";</script>'

function host(): { root: HTMLPreElement; select(start: number, end: number): Selection } {
  const root = document.createElement('pre')
  root.textContent = SOURCE
  document.body.append(root)
  const select = (start: number, end: number): Selection => {
    const text = root.firstChild as Text
    const range = document.createRange()
    range.setStart(text, start)
    range.setEnd(text, end)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    return selection
  }
  return { root, select }
}

afterEach(() => {
  window.getSelection()?.removeAllRanges()
  document.body.innerHTML = ''
})

describe('HTML source selection location', () => {
  it('locates the second of duplicate texts from the real Range, not indexOf', () => {
    // 第一次出现从 5 开始，第二次从 19 开始；真正 Range 选第二次必须给出第二次的偏移。
    expect(SOURCE.indexOf('同一段')).toBe(5)
    expect(SOURCE.indexOf('同一段', 8)).toBe(19)
    expect(SOURCE.lastIndexOf('同一段')).toBe(52)
    const { root, select } = host()
    const selection = select(19, 22)
    const located = readArtifactSourceSelection(root, SOURCE, selection)
    expect(located).toEqual({
      ok: true, text: '同一段',
      range: { start: 19, end: 22, startLine: 2, startColumn: 4, endLine: 2, endColumn: 7 }
    })
    const first = readArtifactSourceSelection(root, SOURCE, select(5, 8))
    expect(first).toMatchObject({ ok: true, range: { start: 5, end: 8, startLine: 1, startColumn: 6, endColumn: 9 } })
  })

  it('counts UTF-16 code units for offsets, columns and surrogate pairs', () => {
    const start = SOURCE.indexOf('😀')
    expect(start).toBeGreaterThan(0)
    expect(SOURCE[start]).toBe('\uD83D')
    expect(sourceLineColumnAt(SOURCE, start)).toEqual({ line: 3, column: 24 })
    // 表情占两个 UTF-16 码元：选中「😀同」起点到「同」之后。
    const { root, select } = host()
    const located = readArtifactSourceSelection(root, SOURCE, select(start, start + 3))
    expect(located).toEqual({
      ok: true, text: '😀同',
      range: { start, end: start + 3, startLine: 3, startColumn: 24, endLine: 3, endColumn: 27 }
    })
    const range = sourceRangeAt(SOURCE, start, start + 3)!
    expect(parseArtifactSourceRange(artifactSourceRangeValue(range))).toEqual(range)
  })

  it('rejects collapsed, blank, outside, mismatched and oversized selections', () => {
    const { root, select } = host()
    expect(readArtifactSourceSelection(root, SOURCE, select(5, 5))).toEqual({ ok: false, reason: 'collapsed' })
    expect(readArtifactSourceSelection(root, SOURCE, select(14, 16))).toEqual({ ok: false, reason: 'blank' })
    // 另一份预览原文（哪怕只是换行差异）不得把旧选区错引到新版本。
    expect(readArtifactSourceSelection(root, SOURCE.replace('\r\n', '\n'), select(19, 22))).toEqual({ ok: false, reason: 'mismatch' })
    const other = document.createElement('pre')
    other.textContent = '外部的同一段'
    document.body.append(other)
    const foreign = document.createRange()
    foreign.setStart(other.firstChild!, 0)
    foreign.setEnd(other.firstChild!, 3)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(foreign)
    expect(readArtifactSourceSelection(root, SOURCE, selection)).toEqual({ ok: false, reason: 'outside' })
    expect(readArtifactSourceSelection(null, SOURCE, selection)).toEqual({ ok: false, reason: 'unavailable' })
    const longText = 'a'.repeat(HTML_SOURCE_QUOTE_MAX + 1)
    const big = document.createElement('pre')
    big.textContent = longText
    document.body.append(big)
    const range = document.createRange()
    range.setStart(big.firstChild!, 0)
    range.setEnd(big.firstChild!, longText.length)
    selection.removeAllRanges()
    selection.addRange(range)
    expect(readArtifactSourceSelection(big, longText, selection)).toEqual({ ok: false, reason: 'too_long' })
  })

  it('rejects malformed or inconsistent ranges and never clamps them', () => {
    expect(parseArtifactSourceRange('bad')).toBeNull()
    expect(parseArtifactSourceRange('5:5:1:1:1:1')).toBeNull()
    expect(parseArtifactSourceRange('0:3:1:1:1:4')).toMatchObject({ start: 0, end: 3 })
    expect(parseArtifactSourceRange('3:2:1:1:1:2')).toBeNull()
    expect(parseArtifactSourceRange('-1:3:1:1:1:4')).toBeNull()
    expect(sourceRangeAt(SOURCE, 0, 0)).toBeNull()
    expect(sourceRangeAt(SOURCE, 0, SOURCE.length + 1)).toBeNull()
    expect(sourceRangeAt(SOURCE, 1.5, 3)).toBeNull()
    expect(sourceLineColumnAt(SOURCE, -1)).toBeNull()
  })
})
