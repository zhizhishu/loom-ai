import { describe, expect, it } from 'vitest'
import { emptyComposer, transitionComposer, type ComposerState } from './LoomApp'
import {
  addOutgoing, bindOutgoingThread, confirmOutgoing, reconcileOutgoing, removeOutgoing, startOutgoing,
  type OutgoingSend
} from './outgoing-sends'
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
const addOutgoingEntry = (sends: readonly OutgoingSend[], localId: string, key: string, draft: { text: string; files: File[] }): readonly OutgoingSend[] =>
  addOutgoing(sends, { localId, originKey: key, itemId: key, threadId: key.startsWith('agent:') ? null : key, agentId: 'a1', draft, consume: true, createdAt: 't' })

describe('send receipts own their drafts and diagnostics', () => {
  it('attributes a failed creation to its agent row without touching the row selected meanwhile', () => {
    const a = 'agent:A', b = 'thread:B'
    let state = edit(emptyComposer(), a, 'A draft')
    const attachment = { name: 'for-B.txt' } as File
    state = transitionComposer(state, { type: 'edit', key: b, patch: { text: 'B draft', files: [attachment] } })
    const aBefore = state.drafts.get(a)!, bBefore = state.drafts.get(b)!
    state = transitionComposer(state, { type: 'fail', key: a, failure: failure('creation rejected'), recovery: { text: aBefore.text, files: [...aBefore.files] } })
    expect(state.drafts.get(b)).toBe(bBefore)
    expect(state.errors.get(b)).toBeUndefined()
    expect(state.errors.get(a)?.message).toBe('creation rejected')
    expect(state.errors.get(a)?.recovery?.text).toBe('A draft')
    expect(state.drafts.get(a)).toBe(aBefore)
  })

  it('adopts a failed draft to the acknowledged ID only; preserves storage, attachments and newer empty edits', () => {
    const a = 'agent:A', created = 'thread:C'
    for (const destination of ['unseen', 'stored', 'cleared during send']) {
      let state = edit(emptyComposer(), a, 'captured')
      state = transitionComposer(state, { type: 'edit', key: a, patch: { files: [{ name: 'photo.png' } as File] } })
      const sent = state.drafts.get(a)!
      if (destination === 'stored') state = transitionComposer(state, { type: 'hydrate', key: created, text: 'saved before receipt' })
      state = transitionComposer(state, { type: 'adopt', threadId: created, from: a })
      if (destination === 'cleared during send') state = edit(state, created, '')
      const before = state.drafts.get(created)
      state = transitionComposer(state, { type: 'fail', key: created, failure: failure('delivery rejected'), recovery: { text: sent.text, files: [...sent.files] } })
      expect(state.drafts.get(created)).toBe(before)
      if (destination === 'unseen') expect(before).toBe(sent)
      else expect(before?.text).toBe(destination === 'stored' ? 'saved before receipt' : '')
      expect(state.errors.get(created)?.message).toBe('delivery rejected')
      expect(state.errors.get(created)?.recovery?.files).toEqual(sent.files)
      expect(state.errors.has(a)).toBe(false)
    }
  })

  it('preserves later same-text edits over a successful send and never clears an unrelated destination', () => {
    const a = 'agent:A', c = 'thread:C'
    let state = edit(emptyComposer(), a, 'same')
    state = edit(state, c, 'saved')
    state = edit(state, a, '') // immediate clear at send time
    state = transitionComposer(state, { type: 'adopt', threadId: c, from: a })
    state = edit(edit(state, a, 'temporary'), a, 'same')
    const sends = reconcileOutgoing(
      confirmOutgoing(startOutgoing(addOutgoing([], {
        localId: 'out-1', originKey: a, itemId: a, threadId: c, agentId: 'a', draft: { text: 'same', files: [] }, consume: true, createdAt: 't'
      }), 'out-1', []), 'out-1', 'm-1'),
      c, new Set(['m-1'])
    )
    expect(sends).toEqual([])
    expect(state.drafts.get(a)?.text).toBe('same')
    expect(state.drafts.get(c)?.text).toBe('saved')
  })

  it('agrees with a keyed production-transition oracle for 192 mixed schedules', () => {
    const keys = ['agent:A', 'thread:B', 'thread:C']
    type Entry = { text: string; revision: number }
    type Original = { text: string; files: File[] }
    for (let seed = 1; seed <= 192; seed++) {
      const next = random(seed)
      let state = emptyComposer(), active = keys[0]!, revision = 0, sendSeq = 0
      let sends: readonly OutgoingSend[] = []
      const entries = new Map<string, Entry>(), present = new Set<string>()
      const errors = new Map<string, { message: string; parked: Original[] }>()
      let pending: { from: string; localId: string; original: Original; created?: string } | null = null
      for (let step = 0; step < 48; step++) {
        const beforeDrafts = state.drafts
        const touched = new Set<string>()
        switch (next(10)) {
          case 0: active = keys[next(keys.length)]!; break
          case 1:
          case 2: {
            const text = ['', 'repeat', '草稿', String(step)][next(4)]!
            state = edit(state, active, text)
            entries.set(active, { text, revision: ++revision }); present.add(active); touched.add(active)
            break
          }
          case 3: {
            if (pending) break
            const submitted = state.drafts.get(active)
            if (!submitted) break
            const original: Original = { text: submitted.text, files: [...submitted.files] }
            const localId = `out-${++sendSeq}`
            pending = { from: active, localId, original }
            sends = startOutgoing(addOutgoingEntry(sends, localId, active, original), localId, [])
            state = edit(state, active, '')
            entries.set(active, { text: '', revision: ++revision }); present.add(active); touched.add(active)
            state = transitionComposer(state, { type: 'clear-error', key: active })
            const err = errors.get(active)
            if (err && !err.parked.length) errors.delete(active)
            break
          }
          case 4: {
            if (!pending || pending.from !== keys[0] || pending.created) break
            const id = keys[2]!
            state = transitionComposer(state, { type: 'adopt', threadId: id, from: pending.from })
            sends = bindOutgoingThread(sends, pending.from, id)
            pending.created = id
            if (present.has(pending.from) && !present.has(id)) {
              entries.set(id, entries.get(pending.from)!)
              entries.set(pending.from, { text: '', revision: ++revision }); present.add(id)
              touched.add(id); touched.add(pending.from)
            }
            const origin = errors.get(pending.from)
            if (origin) {
              const target = errors.get(id)
              errors.set(id, target
                ? { message: origin.message, parked: [...origin.parked, ...target.parked] }
                : { message: origin.message, parked: [...origin.parked] })
              errors.delete(pending.from)
            }
            break
          }
          case 5: {
            if (!pending || (pending.from === keys[0] && !pending.created)) break
            const target = pending.created ?? pending.from
            const id = `m-${seed}-${step}`
            sends = reconcileOutgoing(confirmOutgoing(sends, pending.localId, id), target, new Set([id]))
            pending = null
            break
          }
          case 6: {
            if (!pending) break
            const target = pending.created ?? pending.from
            const message = `failure:${seed}/${step}`
            state = transitionComposer(state, { type: 'fail', key: target, failure: failure(message), recovery: pending.original })
            sends = removeOutgoing(sends, pending.localId)
            const existing = errors.get(target)
            if (existing) { existing.message = message; existing.parked.push(pending.original) }
            else errors.set(target, { message, parked: [pending.original] })
            pending = null
            break
          }
          case 7: {
            const err = errors.get(active)
            if (!err || !err.parked.length) break
            const first = err.parked[0]!
            state = transitionComposer(state, { type: 'recover', key: active })
            touched.add(active); present.add(active)
            const current = entries.get(active)
            const empty = !current || !current.text.trim()
            // Recovering an empty test entry cannot append a pair of blank lines to a later draft.
            const text = empty ? first.text : [current!.text, first.text].filter(Boolean).join('\n\n')
            entries.set(active, { text, revision: ++revision })
            err.parked.shift()
            break
          }
          case 8: {
            const err = errors.get(active)
            if (!err || !err.parked.length) break
            const first = err.parked[0]!
            state = transitionComposer(state, { type: 'consume-recovery', key: active, original: first })
            err.parked.shift()
            if (!err.parked.length) errors.delete(active)
            break
          }
          case 9: {
            state = transitionComposer(state, { type: 'clear-error', key: active })
            const err = errors.get(active)
            if (err && !err.parked.length) errors.delete(active)
            break
          }
        }
        for (const key of keys) {
          if (!touched.has(key)) expect(state.drafts.get(key)).toBe(beforeDrafts.get(key))
          expect(state.drafts.get(key)?.text).toBe(present.has(key) ? entries.get(key)?.text : undefined)
          const err = errors.get(key)
          const failure = state.errors.get(key)
          expect(failure?.message).toBe(err?.message)
          const parked = failure ? (failure.recoveries ?? (failure.recovery ? [failure.recovery] : [])) : []
          expect(parked.length).toBe(err?.parked.length ?? 0)
          expect(parked[0]).toBe(err?.parked[0])
        }
        if (!pending) expect(sends).toEqual([])
      }
    }
  })
})

describe('optimistic send failures keep recoverable text and later drafts', () => {
  it('restores into an empty composer and keeps a later draft recoverable without overwriting it', () => {
    const key = 'th-1'
    let state = edit(emptyComposer(), key, '第一条')
    state = edit(state, key, '') // the optimistic submit clears the editor immediately
    state = edit(state, key, '第二条')
    state = transitionComposer(state, { type: 'fail', key, failure: failure('offline'), recovery: { text: '第一条', files: [] } })
    expect(state.drafts.get(key)?.text).toBe('第二条')
    expect(state.errors.get(key)).toEqual({ ...failure('offline'), recovery: { text: '第一条', files: [] }, recoveries: [{ text: '第一条', files: [] }] })
    state = transitionComposer(state, { type: 'recover', key })
    expect(state.drafts.get(key)?.text).toBe('第二条\n\n第一条')
    expect(state.errors.get(key)?.recovery).toBeUndefined()
    // With nothing typed after the send, the exact original stays parked until explicit recover.
    let empty = edit(emptyComposer(), key, '第一条')
    empty = edit(empty, key, '')
    empty = transitionComposer(empty, { type: 'fail', key, failure: failure('offline'), recovery: { text: '第一条', files: [] } })
    expect(empty.drafts.get(key)?.text).toBe('')
    expect(empty.errors.get(key)).toEqual({ ...failure('offline'), recovery: { text: '第一条', files: [] }, recoveries: [{ text: '第一条', files: [] }] })
    empty = transitionComposer(empty, { type: 'recover', key })
    expect(empty.drafts.get(key)?.text).toBe('第一条')
    expect(empty.errors.get(key)?.recovery).toBeUndefined()
  })

  it('never silently merges complex failed attachments/recipients into a later draft', () => {
    const key = 'th-1'
    const file = {} as File
    const original = { text: '失败原文', files: [file], quote: null, recipients: { memberAgentIds: ['a1'] } }
    let state = edit(emptyComposer(), key, '后续草稿')
    state = transitionComposer(state, { type: 'fail', key, failure: failure('complex'), recovery: original })
    const before = state.drafts.get(key)
    state = transitionComposer(state, { type: 'recover', key })
    expect(state.drafts.get(key)).toBe(before)
    expect(state.errors.get(key)?.recoveries?.[0]).toBe(original)
    // Explicit recover into an empty editor restores the exact files, not a mixed draft.
    let empty = edit(emptyComposer(), key, '')
    empty = transitionComposer(empty, { type: 'fail', key, failure: failure('complex'), recovery: original })
    empty = transitionComposer(empty, { type: 'recover', key })
    expect(empty.drafts.get(key)?.files).toEqual([file])
  })

  it('keeps each failed original independent when later queued messages also fail', () => {
    const key = 'th-1'
    let state = edit(emptyComposer(), key, '第三条')
    state = transitionComposer(state, { type: 'fail', key, failure: failure('first'), recovery: { text: '第一条', files: [] } })
    expect(state.errors.get(key)?.recovery?.text).toBe('第一条')
    state = transitionComposer(state, { type: 'fail', key, failure: failure('second'), recovery: { text: '第二条', files: [] } })
    expect(state.drafts.get(key)?.text).toBe('第三条')
    expect(state.errors.get(key)?.recoveries?.map(item => item.text)).toEqual(['第一条', '第二条'])
    state = transitionComposer(state, { type: 'recover', key })
    expect(state.drafts.get(key)?.text).toBe('第三条\n\n第一条')
    expect(state.errors.get(key)?.recoveries?.map(item => item.text)).toEqual(['第二条'])
  })

  it('consumes only the exact retried failed original on success and keeps other failures and drafts', () => {
    const key = 'th-1'
    const first = { text: '第一条', files: [] }
    const second = { text: '第二条', files: [] }
    let state = edit(emptyComposer(), key, '后续草稿')
    state = transitionComposer(state, { type: 'fail', key, failure: failure('first'), recovery: first })
    state = transitionComposer(state, { type: 'fail', key, failure: failure('second'), recovery: second })
    // A failed retry (no affirmative receipt) leaves every parked original retryable.
    state = transitionComposer(state, { type: 'fail', key, failure: failure('retry failed') })
    expect(state.errors.get(key)?.recoveries?.map(item => item.text)).toEqual(['第一条', '第二条'])
    // Same body with a different object identity must not consume a recovery.
    state = transitionComposer(state, { type: 'consume-recovery', key, original: { text: '第一条', files: [] } })
    expect(state.errors.get(key)?.recoveries?.map(item => item.text)).toEqual(['第一条', '第二条'])
    state = transitionComposer(state, { type: 'consume-recovery', key, original: first })
    expect(state.drafts.get(key)?.text).toBe('后续草稿')
    expect(state.errors.get(key)?.recoveries?.map(item => item.text)).toEqual(['第二条'])
    state = transitionComposer(state, { type: 'consume-recovery', key, original: second })
    expect(state.errors.has(key)).toBe(false)
    expect(state.drafts.get(key)?.text).toBe('后续草稿')
  })

  it('adopts a draft/error to the created thread and consumes the original at the real target key', () => {
    const original = { text: '失败原文', files: [{} as File], quote: null,
      recipients: { memberAgentIds: ['a1'], mentions: [{ agentId: 'a1', displayName: 'Nova' }] } }
    let state = edit(emptyComposer(), 'agent:A', '新草稿')
    state = transitionComposer(state, { type: 'fail', key: 'agent:A', failure: failure('creation failed'), recovery: original })
    state = transitionComposer(state, { type: 'adopt', threadId: 'thread:C', from: 'agent:A' })
    expect(state.drafts.get('thread:C')?.text).toBe('新草稿')
    expect(state.drafts.get('agent:A')?.text).toBe('')
    expect(state.errors.get('thread:C')?.recoveries?.[0]).toBe(original)
    expect(state.errors.has('agent:A')).toBe(false)
    // A stale origin key must not consume or mutate anything.
    state = transitionComposer(state, { type: 'consume-recovery', key: 'agent:A', original })
    expect(state.errors.get('thread:C')?.recoveries?.[0]).toBe(original)
    state = transitionComposer(state, { type: 'consume-recovery', key: 'thread:C', original })
    expect(state.errors.has('thread:C')).toBe(false)
    expect(state.drafts.get('thread:C')?.text).toBe('新草稿')
  })

  it('merges origin failures into an existing destination error slot on adopt', () => {
    const a = { text: 'A失败', files: [] }
    const c = { text: 'C失败', files: [] }
    let state = edit(emptyComposer(), 'agent:A', 'A稿')
    state = transitionComposer(state, { type: 'fail', key: 'agent:A', failure: failure('A'), recovery: a })
    state = edit(state, 'thread:C', 'C稿')
    state = transitionComposer(state, { type: 'fail', key: 'thread:C', failure: failure('C'), recovery: c })
    state = transitionComposer(state, { type: 'adopt', threadId: 'thread:C', from: 'agent:A' })
    expect(state.errors.has('agent:A')).toBe(false)
    expect(state.errors.get('thread:C')?.recoveries?.map(item => item.text)).toEqual(['A失败', 'C失败'])
    expect(state.drafts.get('thread:C')?.text).toBe('C稿')
  })

  it('clears only the targeted error when a new send starts', () => {
    let state = edit(emptyComposer(), 'th-1', 'again')
    state = transitionComposer(state, { type: 'fail', key: 'th-1', failure: failure('old') })
    state = edit(state, 'th-2', 'other')
    state = transitionComposer(state, { type: 'fail', key: 'th-2', failure: failure('keep') })
    state = transitionComposer(state, { type: 'clear-error', key: 'th-1' })
    expect(state.errors.has('th-1')).toBe(false)
    expect(state.errors.get('th-2')).toEqual(failure('keep'))
    // A parked failed original survives starting another send until it is recovered.
    let parked = edit(emptyComposer(), 'th-1', 'later')
    parked = transitionComposer(parked, { type: 'fail', key: 'th-1', failure: failure('old'), recovery: { text: 'failed', files: [] } })
    parked = transitionComposer(parked, { type: 'clear-error', key: 'th-1' })
    expect(parked.errors.get('th-1')?.recovery?.text).toBe('failed')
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
