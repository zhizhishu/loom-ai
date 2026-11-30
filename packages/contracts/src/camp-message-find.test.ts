import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { CoreMethod, ThreadMessageFindMatch, ThreadMessageFindParams, ThreadMessageFindSnapshot } from './index'

/**
 * The current browser shell has no conversation-find UI: the legacy component and its tests were
 * retired with the old shell. This file therefore pins the live Core/client seam: serde field names,
 * Host allowlists, and the read-model rules for order, anchor selection, wrapping and empty results.
 */
const ROOT = new URL('../../../', import.meta.url)
const read = (path: string): string => readFileSync(new URL(path, ROOT), 'utf8')
const readModel = read('crates/rovai-core/src/read_model.rs')
const application = read('crates/rovai-core/src/application.rs')

type ExactKeys<Actual extends PropertyKey, Expected extends PropertyKey> =
  [Exclude<Actual, Expected>] extends [never]
    ? [Exclude<Expected, Actual>] extends [never] ? true : false
    : false

const findWireKeys = [
  'schemaVersion', 'throughGlobalSequence', 'threadId', 'query',
  'totalMatchCount', 'selectedMatchIndex', 'match'
] as const
const findParamKeys = ['threadId', 'query', 'selectedMatchIndex', 'anchorMessageId'] as const
const matchWireKeys = ['messageId', 'messageSequence', 'occurrenceIndex', 'startOffset', 'endOffset'] as const

const snapshotKeysAreExact: ExactKeys<keyof ThreadMessageFindSnapshot, typeof findWireKeys[number]> = true
const paramKeysAreExact: ExactKeys<keyof ThreadMessageFindParams, typeof findParamKeys[number]> = true
const matchKeysAreExact: ExactKeys<keyof ThreadMessageFindMatch, typeof matchWireKeys[number]> = true

function rustBlock(source: string, marker: string): string {
  const start = source.indexOf(marker)
  if (start < 0) throw new Error(`missing Rust marker: ${marker}`)
  const ends = [source.indexOf('\n    pub fn ', start + marker.length), source.indexOf('\n}', start + marker.length)]
    .filter(index => index >= 0)
  return source.slice(start, ends.length ? Math.min(...ends) : source.length)
}

function rustWireKeys(source: string, struct: string): string[] {
  const block = rustBlock(source, `struct ${struct} {`)
  const keys: string[] = []
  let rename: string | null = null
  for (const line of block.split('\n')) {
    const renamed = line.match(/#\[serde\(rename = "([^"]+)"/u)
    if (renamed) rename = renamed[1]!
    const field = line.match(/^\s*(?:pub )?(?:r#)?([a-z][a-z0-9_]*):/u)
    if (!field) continue
    keys.push(rename ?? field[1]!.replace(/_([a-z])/gu, (_, letter: string) => letter.toUpperCase()))
    rename = null
  }
  return keys
}

describe('Thread conversation find contract', () => {
  it('is the method both Host allowlists expose, not just a TypeScript string', () => {
    const method: CoreMethod = 'thread.messages.find'
    expect(method).toBe('thread.messages.find')
    expect(read('apps/desktop/src/main/index.ts')).toContain("'thread.messages.find'")
    expect(read('apps/web/src/client.ts')).toContain("'thread.messages.find'")
  })

  it('matches the current Core find receipt, match row and request field-for-field', () => {
    expect(snapshotKeysAreExact).toBe(true)
    expect(paramKeysAreExact).toBe(true)
    expect(matchKeysAreExact).toBe(true)
    expect(rustWireKeys(readModel, 'ThreadMessageFindSnapshot')).toEqual([...findWireKeys])
    expect(rustWireKeys(application, 'ThreadMessageFindParams')).toEqual([...findParamKeys])
    expect(rustWireKeys(readModel, 'ThreadMessageFindMatch')).toEqual([...matchWireKeys])
  })

  it('keeps the real Core selection rules: ordered matches, wrapped index, anchor at first later row', () => {
    const producer = rustBlock(readModel, 'pub fn camp_messages_find(')
    const select = rustBlock(readModel, 'fn select_camp_message_find_match(')
    const validate = rustBlock(readModel, 'fn validate_camp_message_find_query(')
    const flatten = rustBlock(readModel, 'fn flatten_camp_message_find_matches(')
    expect(validate).toContain('CAMP_MESSAGE_FIND_QUERY_MAX_SCALARS')
    expect(validate).toContain('query.trim().is_empty()')
    expect(flatten).toContain('left.message_sequence')
    expect(flatten).toContain('.then_with(|| left.message_id.cmp(&right.message_id))')
    expect(select).toContain('index.rem_euclid(total_match_count)')
    expect(select).toContain('candidate.message_sequence >= sequence')
    expect(select).toContain('.unwrap_or(0)')
    // Core's own tests pin the selected row, the wrapped index and the empty result.
    expect(readModel).toContain('assert_eq!(anchored.total_match_count, 4);')
    expect(readModel).toContain('assert_eq!(anchored.selected_match_index, Some(2));')
    expect(readModel).toContain('select_camp_message_find_match(&[], None, None),')
  })
})
