// Portions adapted under MIT: Copyright (c) 2026 xintaofei and Codeg contributors
// Original license and source: THIRD_PARTY_NOTICES.md, section 20.
import type { inlineDiffLines } from './file-changes-presentation'

export type InlineDiffLine = ReturnType<typeof inlineDiffLines>[number]
export type SplitDiffRow =
  | { kind: 'pair'; left: InlineDiffLine | null; right: InlineDiffLine | null }
  | { kind: 'hunk' | 'metadata'; text: string }

// The existing reader also tags bare "@@" fragment markers as hunks. Only a
// numbered header establishes coordinates; don't derive line numbers here.
export function isNumberedHunk(line: InlineDiffLine): boolean {
  return line.kind === 'hunk' && /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line.text)
}

export function hasSplitDiffHunks(lines: readonly InlineDiffLine[]): boolean {
  let inHunk = false
  let changed = false
  for (const line of lines) {
    if (line.kind === 'hunk') {
      if (!isNumberedHunk(line)) return false
      inHunk = true
    } else if (line.kind === 'addition' || line.kind === 'deletion') {
      if (!inHunk) return false
      changed = true
    }
  }
  return changed
}

/** Zip each delete run with its immediately following add run. A null side
 * is a filler, distinct from a real blank line. Headers and notes span both
 * columns, and context lines retain each side's own coordinate. */
export function toSplitRows(lines: readonly InlineDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.kind !== 'deletion' && line.kind !== 'addition') {
      rows.push(line.kind === 'context'
        ? { kind: 'pair', left: line, right: line }
        : { kind: line.kind, text: line.text })
      i++
      continue
    }

    const start = i
    while (lines[i]?.kind === 'deletion') i++
    const middle = i
    while (lines[i]?.kind === 'addition') i++
    const removed = middle - start
    const added = i - middle
    for (let offset = 0; offset < Math.max(removed, added); offset++) {
      rows.push({
        kind: 'pair',
        left: offset < removed ? lines[start + offset] : null,
        right: offset < added ? lines[middle + offset] : null
      })
    }
  }
  return rows
}
