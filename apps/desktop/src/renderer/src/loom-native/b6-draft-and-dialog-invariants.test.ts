import { describe, expect, it } from 'vitest'
import { emptyComposer, transitionComposer, type ComposerState } from './LoomApp'
import { finishRoomWorkspacePick } from './RoomDialog'
import { emptyRoomDraft } from './room-service'

function random(seed: number) {
  let state = seed >>> 0
  return (limit: number) => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % limit
  }
}

const failure = (message: string) => ({ message, diagnostic: 'HTTP 503' })
const edit = (state: ComposerState, key: string, text: string) =>
  transitionComposer(state, { type: 'edit', key, patch: { text } })

describe('send receipts own their drafts and diagnostics', () => {
  it('rejects a failed creation back to its agent row, not the row selected while waiting', () => {
    const a = 'agent:A', b = 'thread:B'
    let state = edit(emptyComposer(), a, 'A draft')
    const attachment = { name: 'for-B.txt' } as File // only identity matters to this transition
    state = transitionComposer(state, { type: 'edit', key: b, patch: { text: 'B draft', files: [attachment] } })
    const aBefore = state.drafts.get(a)!, bBefore = state.drafts.get(b)!
    state = transitionComposer(state, { type: 'submit', key: a, draft: aBefore, consume: true })
    state = transitionComposer(state, { type: 'reject', failure: failure('creation rejected') })
    expect(state.drafts.get(b)).toBe(bBefore)
    expect(state.errors.get(b)).toBeUndefined()
    expect(state.errors.get(a)).toEqual(failure('creation rejected'))
    expect(state.drafts.get(a)).toBe(aBefore)
  })

  it('moves a retry to an acknowledged ID only; preserves storage, attachments and newer empty edits', () => {
    const a = 'agent:A', created = 'thread:C'
    for (const destination of ['unseen', 'stored', 'cleared during send']) {
      let state = edit(emptyComposer(), a, 'captured')
      state = transitionComposer(state, { type: 'edit', key: a, patch: { files: [{ name: 'photo.png' } as File] } })
      const sent = state.drafts.get(a)!
      state = transitionComposer(state, { type: 'submit', key: a, draft: sent, consume: true })
      if (destination === 'stored') state = transitionComposer(state, { type: 'hydrate', key: created, text: 'saved before receipt' })
      state = transitionComposer(state, { type: 'created', threadId: created })
      if (destination === 'cleared during send') state = edit(state, created, '')
      const before = state.drafts.get(created)
      state = transitionComposer(state, { type: 'reject', failure: failure('delivery rejected') })
      expect(state.drafts.get(created)).toBe(before)
      if (destination === 'unseen') expect(before).toBe(sent)
      else expect(before?.text).toBe(destination === 'stored' ? 'saved before receipt' : '')
      expect(state.errors.get(created)).toEqual(failure('delivery rejected'))
      expect(state.errors.has(a)).toBe(false)
    }
  })

  it('preserves later same-text edits over a successful send and never clears an unrelated destination', () => {
    const a = 'agent:A', c = 'thread:C'
    let state = edit(emptyComposer(), a, 'same')
    state = edit(state, c, 'saved')
    state = transitionComposer(state, { type: 'submit', key: a, draft: state.drafts.get(a)!, consume: true })
    state = transitionComposer(state, { type: 'created', threadId: c })
    state = edit(edit(state, a, 'temporary'), a, 'same')
    state = transitionComposer(state, { type: 'resolve' })
    expect(state.drafts.get(a)?.text).toBe('same')
    expect(state.drafts.get(c)?.text).toBe('saved')
  })

  it('agrees with a keyed edit-revision oracle for 192 mixed schedules', () => {
    const keys = ['agent:A', 'thread:B', 'thread:C']
    type Revision = { text: string; revision: number }
    for (let seed = 1; seed <= 192; seed++) {
      const next = random(seed)
      let state = emptyComposer(), active = keys[0]!, revision = 0
      const entries = new Map<string, Revision>(), messages = new Map<string, string>()
      let pending: { from: string; sent: number; created?: string; adopted?: boolean } | null = null
      for (let step = 0; step < 48; step++) {
        switch (next(7)) {
          case 0: active = keys[next(keys.length)]!; break
          case 1:
          case 2: {
            const text = ['', 'repeat', '草稿', String(step)][next(4)]!
            state = edit(state, active, text)
            entries.set(active, { text, revision: ++revision })
            break
          }
          case 3: {
            const submitted = state.drafts.get(active), expected = entries.get(active)
            if (!submitted || !expected || pending) break
            pending = { from: active, sent: expected.revision }
            messages.delete(active)
            state = transitionComposer(state, { type: 'submit', key: active, draft: submitted, consume: true })
            break
          }
          case 4: {
            if (!pending || pending.from !== keys[0] || pending.created) break
            const id = keys[2]!
            pending.created = id
            pending.adopted = !entries.has(id)
            if (pending.adopted) entries.set(id, entries.get(pending.from)!)
            state = transitionComposer(state, { type: 'created', threadId: id })
            break
          }
          case 5:
            if (pending) {
              const ids = [pending.from]
              if (pending.adopted && pending.created) ids.push(pending.created)
              for (const id of ids) {
                if (entries.get(id)?.revision === pending.sent) entries.set(id, { text: '', revision: ++revision })
              }
              state = transitionComposer(state, { type: 'resolve' })
              pending = null
            }
            break
          case 6:
            if (pending) {
              const message = `failure:${seed}/${step}`
              messages.set(pending.created ?? pending.from, message)
              state = transitionComposer(state, { type: 'reject', failure: failure(message) })
              pending = null
            }
        }
        // Check the current view at every switch, including returning to an earlier
        // failed conversation, and verify that non-visible recovery slots survived.
        expect(state.errors.get(active)?.message).toBe(messages.get(active))
        for (const key of keys) {
          expect(state.drafts.get(key)?.text).toBe(entries.get(key)?.text)
        }
      }
    }
  })
})

describe('room directory picker', () => {
  it('applies a genuine choice even if the initial default finished loading during the picker', () => {
    const current = { draft: { ...emptyRoomDraft(), name: 'new name', workspace: { name: 'default', projectPath: '/default' } },
      changed: true, workspaceRevision: 0 }
    const selected = { name: 'chosen', projectPath: '/chosen' }
    const after = finishRoomWorkspacePick(current, 0, null, selected)
    expect(after.draft).toEqual({ ...current.draft, workspace: selected })
    expect(after.workspaceRevision).toBe(1)
  })

  it('preserves cancellation, dirty state and edits received during 256 picker schedules', () => {
    for (let seed = 1; seed <= 256; seed++) {
      const next = random(seed)
      const initial = next(2) ? { name: 'start', projectPath: '/start' } : null
      const concurrentPath = next(4) === 0
      const current = {
        draft: { ...emptyRoomDraft(), name: `typed-${seed}`, memberAgentIds: [`agent-${seed}`],
          workspace: concurrentPath ? { name: 'edited', projectPath: '/edited' } : initial },
        changed: !!next(2) || concurrentPath, workspaceRevision: concurrentPath ? 2 : 1
      }
      const pick = next(3)
      // Cancellation from chooseRoomWorkspace returns the original workspace,
      // including the non-null case. The host may rename a same-path entry.
      const selected = pick === 0 ? initial : pick === 1 && initial ? { ...initial, name: 'alias' }
        : { name: 'chosen', projectPath: '/new' }
      const result = finishRoomWorkspacePick(current, 1, initial, selected)
      if (!selected || selected.projectPath === initial?.projectPath || concurrentPath) {
        expect(result).toBe(current)
      } else {
        expect(result.changed).toBe(true)
        expect(result.draft).toEqual({ ...current.draft, workspace: selected })
        expect(result.draft.memberAgentIds).toBe(current.draft.memberAgentIds)
      }
    }
  })
})
