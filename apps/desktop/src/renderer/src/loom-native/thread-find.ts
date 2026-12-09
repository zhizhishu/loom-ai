/*
 * MIT License
 *
 * Copyright (c) 2026 Rakazo contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import type { ThreadMessageFindMatch } from '@contracts'

export const THREAD_FIND_DELAY_MS = 200
export const THREAD_FIND_MAX_SCALARS = 512
const HIGHLIGHT = 'ln-thread-find-match'

export type MatchText = { before: string; hit: string; after: string }

// Core folds each Unicode scalar separately (e.g. İ expands) and returns
// offsets in the original scalars, not UTF-16 indexes or Markdown DOM offsets.
const fold = (value: string): string => Array.from(value, char => char.toLowerCase()).join('')

export function matchText(body: string, query: string, match: ThreadMessageFindMatch): MatchText | null {
  const { startOffset, endOffset } = match
  if (!Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset)
    || startOffset < 0 || endOffset <= startOffset) return null
  let start = 0, end = 0, scalars = 0
  for (const char of body) {
    if (scalars === startOffset) start = end
    end += char.length
    if (++scalars === endOffset) break
  }
  if (scalars !== endOffset) return null
  const hit = body.slice(start, end)
  const needle = fold(query)
  const units = Array.from(hit, char => char.toLowerCase())
  const folded = units.join('')
  const at = folded.indexOf(needle)
  // An around read can be newer than the find. Never paint an unrelated slice.
  if (!needle || at < 0 || at >= units[0].length || at + needle.length <= folded.length - units[units.length - 1].length) return null
  return { before: body.slice(0, start), hit, after: body.slice(end) }
}

/**
 * Adapted from chat-find.ts: locate the endpoints in real Text nodes, so the
 * selected range can cross inline elements. Only the selected message's body
 * participates. Core, not this projection, owns the count and occurrence order.
 */
export function renderedMatch(root: HTMLElement, text: MatchText): Range | null {
  const source = text.before + text.hit + text.after
  const start = text.before.length
  const end = start + text.hit.length
  const walker = root.ownerDocument.createTreeWalker(root)
  const spans: { node: Text; offset: number }[] = []
  let cursor = 0
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (current.nodeType !== Node.TEXT_NODE) continue
    const node = current as Text
    if (!node.data || node.parentElement?.closest('button, summary, [hidden], [aria-hidden="true"], .ln-sr-only')) continue
    const offset = source.indexOf(node.data, cursor)
    if (offset < 0) continue // generated UI text, not part of the searchable body
    spans.push({ node, offset })
    cursor = offset + node.length
  }
  const first = spans.find(span => span.offset <= start && start < span.offset + span.node.length)
  const last = spans.find(span => span.offset < end && end <= span.offset + span.node.length)
  if (!first || !last) return null

  // Markdown may hide an identically spelled URL or delimiter. If aligning
  // from the other end picks different endpoints, show the exact source instead.
  cursor = source.length
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i]
    cursor = source.lastIndexOf(span.node.data, cursor - span.node.length)
    if ((span === first || span === last) && cursor !== span.offset) return null
    if (span === first) break
  }
  const range = root.ownerDocument.createRange()
  range.setStart(first.node, start - first.offset)
  range.setEnd(last.node, end - last.offset)
  return range.toString() === text.hit ? range : null
}

/** Reveal within the transcript and nested code scrollers, never the app frame. */
export function revealMatch(transcript: HTMLElement, row: HTMLElement, text: MatchText) {
  const body = row.querySelector<HTMLElement>('.ln-collapsible-content, .ln-execution-record > [data-agent-markdown]')
  const range = body && renderedMatch(body, text)
  const target = range?.startContainer.parentElement ?? body ?? row
  const opened: HTMLDetailsElement[] = []
  for (let el: HTMLElement | null = target; el && el !== row; el = el.parentElement) {
    if (el instanceof HTMLDetailsElement && !el.open) { el.open = true; opened.push(el) }
  }
  row.dataset.threadFindCurrent = ''
  const registry = typeof CSS !== 'undefined' ? CSS.highlights : undefined
  const paint = range && registry && typeof Highlight !== 'undefined' ? new Highlight(range) : null
  if (paint) registry?.set(HIGHLIGHT, paint)
  for (let box: HTMLElement | null = target; box; box = box.parentElement) {
    const rect = range?.getBoundingClientRect?.() ?? row.getBoundingClientRect()
    const view = box.getBoundingClientRect()
    if (box.scrollWidth > box.clientWidth && (rect.left < view.left || rect.right > view.right)) {
      box.scrollLeft += rect.left - view.left - (view.width - rect.width) / 2
    }
    if (box === transcript || box.scrollHeight > box.clientHeight) {
      box.scrollTop += rect.top - view.top - (view.height - rect.height) / 2
    }
    if (box === transcript) break
  }
  return {
    located: range !== null,
    clear() {
      delete row.dataset.threadFindCurrent
      for (const details of opened) details.open = false
      if (paint && registry?.get(HIGHLIGHT) === paint) registry.delete(HIGHLIGHT)
    }
  }
}
