import { uiAttribute } from '../interface-language'

// Adapted from agent-purge's lib/project.mjs:218–235 (MIT; see THIRD_PARTY_NOTICES.md).
const MAX_LINES_PER_SIDE = 240
const toLines = (text: string): string[] => text ? text.split(/\r\n?|\n/) : []

/** One replacement hunk between the common prefix and suffix. Only the preview is capped. */
export function lineDiff(before: string, after: string, limit = MAX_LINES_PER_SIDE) {
  const oldLines = toLines(before)
  const newLines = toLines(after)
  let start = 0
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start++

  let oldEnd = oldLines.length
  let newEnd = newLines.length
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--
    newEnd--
  }
  const removed = oldEnd - start
  const added = newEnd - start
  if (!removed && !added) return { text: uiAttribute('人格正文没有变化。'), removed, added, truncated: false }

  const cap = Math.max(0, Math.min(MAX_LINES_PER_SIDE, Math.trunc(limit) || 0))
  const lines = [uiAttribute('从第 {0} 行起：移除 {1} 行，新增 {2} 行。', start + 1, removed, added)]
  const append = (prefix: '-' | '+', source: string[], count: number) => {
    const visible = Math.min(count, cap)
    for (let i = 0; i < visible; i++) lines.push(`${prefix} ${source[start + i]}`)
    if (visible < count) lines.push(`${prefix} ${uiAttribute('…（另有 {0} 行）', count - visible)}`)
  }
  append('-', oldLines, removed)
  append('+', newLines, added)
  return { text: lines.join('\n'), removed, added, truncated: removed > cap || added > cap }
}
