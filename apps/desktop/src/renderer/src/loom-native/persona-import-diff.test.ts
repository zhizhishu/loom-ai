import { describe, expect, it } from 'vitest'
import { lineDiff } from './persona-import-diff'

describe('persona import lineDiff', () => {
  it('treats CRLF and LF as the same text, including blank lines', () => {
    const unchanged = { text: '人格正文没有变化。', added: 0, removed: 0, truncated: false }
    expect(lineDiff('one\r\n\r\ntwo', 'one\n\ntwo')).toEqual(unchanged)
    expect(lineDiff('', '')).toEqual(unchanged)
  })

  it('shows one replacement hunk without the unchanged prefix or suffix', () => {
    expect(lineDiff('start\r\nold\r\nend', 'start\nnew\nextra\nend')).toEqual({
      text: '从第 2 行起：移除 1 行，新增 2 行。\n- old\n+ new\n+ extra',
      added: 2, removed: 1, truncated: false
    })
  })

  it('does not invent a line for an empty body or trim real blank lines', () => {
    expect(lineDiff('', 'one')).toMatchObject({ added: 1, removed: 0 })
    expect(lineDiff('one', '')).toMatchObject({ added: 0, removed: 1 })
    expect(lineDiff('one\n', 'one')).toMatchObject({ added: 0, removed: 1 })
  })

  it('caps each side at 240 displayed lines without capping its count', () => {
    const lines = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => prefix + (i + 1)).join('\n')
    expect(lineDiff('', lines('new', 240)).truncated).toBe(false)
    expect(lineDiff('', 'one\ntwo', 1)).toMatchObject({ added: 2, truncated: true, text: expect.not.stringContaining('+ two') })
    const diff = lineDiff(lines('old', 243), lines('new', 241))
    expect(diff).toMatchObject({ removed: 243, added: 241, truncated: true })
    expect(diff.text).toContain('- old240\n- …（另有 3 行）\n+ new1')
    expect(diff.text).toContain('+ new240\n+ …（另有 1 行）')
    expect(diff.text).not.toMatch(/old241|new241/)
  })
})
