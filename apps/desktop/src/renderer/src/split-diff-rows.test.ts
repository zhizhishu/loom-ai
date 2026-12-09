// @vitest-environment happy-dom
import { act, createElement, type ComponentProps, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadClient } from './camp-client'
import { CompactSplitDiff } from './CompactSplitDiff'
import { ModifiedFileRow, type PresentableExecutionEvidence } from './ExecutionToolGroup'
import { inlineDiffLines } from './file-changes-presentation'
import { changeInterfaceLanguage } from './interface-language'
import { languageTestApi } from './interface-language-test-api'
import { toSplitRows } from './split-diff-rows'

const client = vi.hoisted(() => ({ request: vi.fn<ThreadClient['request']>() }))
vi.mock('./camp-client', async importOriginal => ({
  ...(await importOriginal<typeof import('./camp-client')>()),
  useThreadClient: () => client
}))

// Read the two coordinates independently, just as the left and right gutters do.
function split(...patch: string[]) {
  return toSplitRows(inlineDiffLines(patch.join('\n'))).map(row => row.kind === 'pair'
    ? [row.left && [row.left.oldLine, row.left.text], row.right && [row.right.newLine, row.right.text]]
    : row.text)
}

describe('toSplitRows', () => {
  it('returns no rows for an empty diff', () => {
    expect(split()).toEqual([])
  })

  it('keeps pure additions on the right, including a real blank line', () => {
    const hunk = '@@ -0,0 +9,2 @@'
    expect(split(hunk, '+first', '+')).toEqual([hunk, [null, [9, 'first']], [null, [10, '']]])
  })

  it('keeps pure deletions on the left without fabricating a new coordinate', () => {
    const hunk = '@@ -30,2 +0,0 @@'
    expect(split(hunk, '-old', '-')).toEqual([hunk, [[30, 'old'], null], [[31, ''], null]])
  })

  it('zips unequal replacements positionally on either side of context', () => {
    const hunk = '@@ -5,4 +25,4 @@'
    expect(split(hunk, '-a', '-b', '+x', ' shared', '-c', '+y', '+z')).toEqual([
      hunk, [[5, 'a'], [25, 'x']], [[6, 'b'], null], [[7, 'shared'], [26, 'shared']],
      [[8, 'c'], [27, 'y']], [null, [28, 'z']]
    ])
  })

  it('does not pair across a hunk header or metadata', () => {
    const first = '@@ -4 +3,0 @@'
    const second = '@@ -20 +18,2 @@'
    const note = '\\ No newline at end of file'
    expect(split(first, '-early', second, '+later', '-last', note, '+tail')).toEqual([
      first, [[4, 'early'], null], second, [null, [18, 'later']], [[20, 'last'], null],
      note, [null, [19, 'tail']]
    ])
  })
})

describe('inline tool diff', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    await changeInterfaceLanguage(languageTestApi, 'en')
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(async () => {
    act(() => { root.unmount() })
    host.remove()
    client.request.mockReset()
    vi.unstubAllGlobals()
    await changeInterfaceLanguage(languageTestApi, 'zh-CN')
  })

  const render = (element: ReactElement): void => { act(() => { root.render(element) }) }
  const preview = (...patch: string[]): void => {
    render(createElement(CompactSplitDiff, { lines: inlineDiffLines(patch.join('\n')) }))
  }
  const button = (label: string): HTMLButtonElement => {
    const target = [...host.querySelectorAll('button')].find(node => node.textContent?.trim() === label)
    if (!target) throw new Error('Missing button: ' + label)
    return target
  }
  const click = (label: string): void => { act(() => { button(label).click() }) }
  const openFileRow = async (): Promise<void> => {
    const details = host.querySelector('details')
    if (!details) throw new Error('Missing file row')
    await act(async () => {
      details.open = true
      details.dispatchEvent(new Event('toggle', { bubbles: true }))
    })
  }

  it('defaults to Unified and exposes aligned, labelled old/new cells in split mode', () => {
    preview('@@ -8,2 +50 @@', '-one', '-two', '+用户内容')
    expect(button('Unified').getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('table')).toBeNull()
    click('Side by side')
    expect(button('Side by side').getAttribute('aria-pressed')).toBe('true')
    expect([...host.querySelectorAll('th')].map(th => th.textContent)).toEqual(['Before', 'After'])
    const [header, replacement, remainder] = host.querySelectorAll('tbody tr')
    expect(header.querySelector('td')?.getAttribute('colspan')).toBe('2')
    expect([...replacement.querySelectorAll('code')].map(code => code.textContent)).toEqual(['one', '用户内容'])
    expect([...replacement.querySelectorAll('.ln-split-diff-gutter')].map(cell => cell.textContent?.trim()))
      .toEqual(['8 −', '50 +'])
    expect(remainder.querySelector('.is-empty')?.textContent).toBe('')
    click('Unified')
    expect(host.querySelector('table')).toBeNull()
    expect(host.querySelectorAll('.modified-file-diff-line.is-deletion')).toHaveLength(2)
  })

  it('keeps plain output, bare hunk markers and context-only hunks out of split mode', () => {
    preview('Binary files differ')
    expect(host.textContent).toBe('Binary files differ')
    preview('@@', '-old', '+new')
    expect(host.querySelector('button')).toBeNull()
    expect(host.querySelector('.is-deletion')?.textContent).toBe('−old')
    expect(host.querySelector('.is-addition')?.textContent).toBe('+new')
    preview('@@ -7 +9 @@', ' same')
    expect(host.querySelector('button')).toBeNull()
    expect(host.querySelector('.is-context code')?.textContent).toBe('same')
  })

  it('caps unified code rows across hunks without counting or stranding a header', () => {
    const first = Array.from({ length: 400 }, (_, i) => '+' + i)
    preview('@@ -0,0 +1,400 @@', ...first)
    expect(host.querySelector('.ln-split-diff-more')).toBeNull()
    preview('@@ -0,0 +1,400 @@', ...first, '@@ -3,0 +404 @@', '+last')
    expect(host.querySelectorAll('.is-addition')).toHaveLength(400)
    expect(host.querySelectorAll('.is-hunk')).toHaveLength(1)
    click('Show remaining lines (1)')
    expect(host.querySelectorAll('.is-addition')).toHaveLength(401)
    expect(host.querySelectorAll('.is-hunk')).toHaveLength(2)
    expect(host.querySelector('.ln-split-diff-more')).toBeNull()
    preview('@@ -0,0 +1,402 @@', ...first, '+next', '+last')
    expect(host.querySelectorAll('.is-addition')).toHaveLength(400)
    expect(host.querySelector('.ln-split-diff-more')?.textContent).toBe('Show remaining lines (2)')
  })

  it('loads deferred evidence once; switching layouts and revealing whole pairs make no RPC', async () => {
    const change = { path: 'src/view.ts', changeKind: 'update' as const, additions: 402, deletions: 401, diff: '' }
    const diff = ['@@ -1,401 +1,402 @@',
      ...Array.from({ length: 401 }, (_, i) => '-old ' + (i + 1)),
      ...Array.from({ length: 402 }, (_, i) => '+new ' + (i + 1))].join('\n')
    const evidence: PresentableExecutionEvidence = {
      id: 'file-edit', agentRunId: 'run', executionEpoch: 1, sequence: 1, eventType: 'activity.completed',
      kind: 'file_change', phase: 'completed', payload: {}, contentBlobId: 'blob', contentByteCount: diff.length,
      isTruncated: true, occurredAt: '2026-12-01T00:00:00Z'
    }
    client.request.mockResolvedValue({ canonical: { diffProjection: { entries: [{ ...change, diff }] } } })
    const onFileOpenError = vi.fn()
    render(createElement(ModifiedFileRow, {
      threadId: 'thread', change, semanticKind: 'unified_diff_snapshot', completeEvidence: evidence, onFileOpenError
    }))
    expect(client.request).not.toHaveBeenCalled()
    await openFileRow()
    const read = ['agentRunEvidence.getContent', { threadId: 'thread', evidenceId: evidence.id }]
    expect(client.request.mock.calls).toEqual([read])
    expect(host.querySelectorAll('.is-deletion')).toHaveLength(400)
    expect(host.querySelector('.ln-split-diff-more')?.textContent).toBe('Show remaining lines (403)')

    click('Side by side')
    expect(host.querySelectorAll('td.is-deletion')).toHaveLength(400)
    const additions = host.querySelectorAll('td.is-addition code')
    expect(additions).toHaveLength(400)
    expect(additions[399].textContent).toBe('new 400')
    click('Show remaining lines (2)')
    expect(host.querySelectorAll('td.is-addition')).toHaveLength(402)
    expect(host.querySelectorAll('td.is-empty')).toHaveLength(1)
    click('Unified')
    expect(host.querySelectorAll('.is-addition')).toHaveLength(402)
    expect(host.querySelector('.ln-split-diff-more')).toBeNull()
    expect(client.request.mock.calls).toEqual([read])
    expect(onFileOpenError).not.toHaveBeenCalled()
  })

  it.each(['exact_mutation', 'reported_mutation'] as const)('leaves %s fragments unnumbered', async semanticKind => {
    const props: ComponentProps<typeof ModifiedFileRow> = {
      threadId: 'thread', change: { path: 'a.ts', changeKind: 'update', additions: 1, deletions: 1,
        diff: '@@ -25 +80 @@\n-old\n+new' }, semanticKind, onFileOpenError: vi.fn()
    }
    render(createElement(ModifiedFileRow, props))
    await openFileRow()
    expect(host.querySelector('.ln-split-diff-controls')).toBeNull()
    expect(host.querySelector('.is-deletion')?.textContent).toBe('-old')
    expect(host.querySelector('.is-addition')?.textContent).toBe('+new')
    expect(Boolean(host.querySelector('.is-metadata'))).toBe(semanticKind === 'reported_mutation')
    expect(client.request).not.toHaveBeenCalled()
  })
})
