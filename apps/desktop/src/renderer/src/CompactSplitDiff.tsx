// Portions adapted under MIT: Copyright (c) 2026 xintaofei and Codeg contributors
// Original license and source: THIRD_PARTY_NOTICES.md, section 20.
import { useMemo, useState, type JSX } from 'react'
import { useUiText } from './interface-language'
import { hasSplitDiffHunks, isNumberedHunk, toSplitRows, type InlineDiffLine, type SplitDiffRow } from './split-diff-rows'

const INITIAL_ROWS = 400

// Count code rows in the selected layout, not hunk headers or metadata. In
// split mode the cut is after pairing, so a replacement is never cut in half.
function previewRows<T extends InlineDiffLine | SplitDiffRow>(rows: readonly T[], showAll: boolean) {
  if (showAll || rows.length <= INITIAL_ROWS) return { rows, remaining: 0 }
  let count = 0
  let end = rows.length
  for (const [index, row] of rows.entries()) {
    if (row.kind === 'hunk' || row.kind === 'metadata') continue
    if (++count === INITIAL_ROWS) end = index + 1
  }
  const remaining = Math.max(0, count - INITIAL_ROWS)
  return { rows: remaining ? rows.slice(0, end) : rows, remaining }
}

function mark(kind: InlineDiffLine['kind']): string {
  return kind === 'addition' ? '+' : kind === 'deletion' ? '−' : ''
}

function unifiedLine(line: InlineDiffLine, index: number, numbered = true): JSX.Element {
  const className = `modified-file-diff-line is-${line.kind}`
  if (line.kind === 'hunk' || line.kind === 'metadata') {
    return <div className={className} key={index}><code>{line.text}</code></div>
  }
  return <div className={className} key={index}>
    <span aria-hidden="true">{mark(line.kind)}</span>
    <span aria-hidden="true">{numbered ? line.oldLine : null}</span>
    <span aria-hidden="true">{numbered ? line.newLine : null}</span>
    <code>{line.text || ' '}</code>
  </div>
}

function SplitCell({ line, side }: { line: InlineDiffLine | null; side: 'old' | 'new' }): JSX.Element {
  if (line === null) return <td className="ln-split-diff-cell is-empty" />
  return <td className={`ln-split-diff-cell is-${line.kind}`}>
    <div className="ln-split-diff-line">
      <span className="ln-split-diff-gutter">{side === 'old' ? line.oldLine : line.newLine} {mark(line.kind)}</span>
      <code>{line.text || ' '}</code>
    </div>
  </td>
}

function SplitTable({ rows }: { rows: readonly SplitDiffRow[] }): JSX.Element {
  const t = useUiText()
  return <table className="ln-split-diff-table" dir="ltr">
    <thead><tr><th scope="col">{t('修改前')}</th><th scope="col">{t('修改后')}</th></tr></thead>
    <tbody>{rows.map((row, index) => row.kind === 'pair'
      ? <tr key={index}>
          <SplitCell line={row.left} side="old" />
          <SplitCell line={row.right} side="new" />
        </tr>
      : <tr key={index}><td colSpan={2} className="ln-split-diff-note"><code>{row.text}</code></td></tr>
    )}</tbody>
  </table>
}

function HunkDiff({ lines }: { lines: readonly InlineDiffLine[] }): JSX.Element {
  const t = useUiText()
  const [split, setSplit] = useState(false)
  // A newer evidence snapshot must start capped, even if the row stays open.
  const [revealedLines, setRevealedLines] = useState<readonly InlineDiffLine[] | null>(null)
  const showAll = revealedLines === lines
  const preview = useMemo(() => split
    ? { layout: 'split' as const, ...previewRows(toSplitRows(lines), showAll) }
    : { layout: 'unified' as const, ...previewRows(lines, showAll) }, [lines, split, showAll])

  return <div className="ln-split-diff-preview">
    <div className="ln-segment-tabs ln-split-diff-controls" role="group" aria-label={t('差异视图')}>
      <button type="button" aria-pressed={!split} className={!split ? 'is-selected' : undefined}
        onClick={() => setSplit(false)}>{t('统一')}</button>
      <button type="button" aria-pressed={split} className={split ? 'is-selected' : undefined}
        onClick={() => setSplit(true)}>{t('并排')}</button>
    </div>
    {preview.layout === 'split'
      ? <SplitTable rows={preview.rows} />
      : <div dir="ltr">{preview.rows.map((line, index) => unifiedLine(line, index))}</div>}
    {preview.remaining > 0 && <button className="ln-split-diff-more" type="button" onClick={() => setRevealedLines(lines)}>
      {t('展开其余 {0} 行', preview.remaining)}
    </button>}
  </div>
}

/** Presentation only: both layouts consume the same already-loaded lines. */
export function CompactSplitDiff({ lines }: { lines: readonly InlineDiffLine[] }): JSX.Element {
  const canSplit = useMemo(() => hasSplitDiffHunks(lines), [lines])
  if (canSplit) return <HunkDiff lines={lines} />

  // Preserve plain content; an unnumbered marker cannot establish gutters.
  let numbered = false
  return <>{lines.map((line, index) => {
    if (line.kind === 'hunk') numbered = isNumberedHunk(line)
    return unifiedLine(line, index, numbered)
  })}</>
}
