import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { CoreMethod, ThreadMessageAroundParams, ThreadMessageAroundSnapshot } from './index'

/**
 * The browser shell no longer has an around/find reader (the legacy ThreadWorkspace was retired),
 * so this file pins the actual wire seam instead of reading a locally invented snapshot back:
 * the Core producer's serde fields, the Host allowlists that can reach it, and the read-model
 * rules that decide `sourceAvailable` / the next real row. The Rust integration assertions are
 * the executable evidence for the bounded window; TypeScript only mirrors the receipt.
 */
const ROOT = new URL('../../../', import.meta.url)
const read = (path: string): string => readFileSync(new URL(path, ROOT), 'utf8')
const readModel = read('crates/rovai-core/src/read_model.rs')
const application = read('crates/rovai-core/src/application.rs')

type ExactKeys<Actual extends PropertyKey, Expected extends PropertyKey> =
  [Exclude<Actual, Expected>] extends [never]
    ? [Exclude<Expected, Actual>] extends [never] ? true : false
    : false

const aroundWireKeys = [
  'schemaVersion', 'throughGlobalSequence', 'threadId', 'anchorMessageId',
  'sourceAvailable', 'messages', 'nextMessageSequence'
] as const
const aroundParamKeys = ['threadId', 'messageId'] as const

const aroundKeysAreExact: ExactKeys<keyof ThreadMessageAroundSnapshot, typeof aroundWireKeys[number]> = true
const aroundParamKeysAreExact: ExactKeys<keyof ThreadMessageAroundParams, typeof aroundParamKeys[number]> = true

function rustBlock(source: string, marker: string): string {
  const start = source.indexOf(marker)
  if (start < 0) throw new Error(`missing Rust marker: ${marker}`)
  const ends = [source.indexOf('\n    pub fn ', start + marker.length), source.indexOf('\n}', start + marker.length)]
    .filter(index => index >= 0)
  return source.slice(start, ends.length ? Math.min(...ends) : source.length)
}

/** Read the serde wire names, not the Rust field names (camp_id is renamed to threadId). */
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

describe('Thread message anchored read contract', () => {
  it('is the method both Host allowlists expose, not just a TypeScript string', () => {
    const method: CoreMethod = 'thread.messages.around'
    expect(method).toBe('thread.messages.around')
    expect(read('apps/desktop/src/main/index.ts')).toContain("'thread.messages.around'")
    expect(read('apps/web/src/client.ts')).toContain("'thread.messages.around'")
  })

  it('matches the current Core around receipt and request field-for-field', () => {
    expect(aroundKeysAreExact).toBe(true)
    expect(aroundParamKeysAreExact).toBe(true)
    expect(rustWireKeys(readModel, 'ThreadMessageAroundSnapshot')).toEqual([...aroundWireKeys])
    expect(rustWireKeys(application, 'ThreadMessageAroundParams')).toEqual([...aroundParamKeys])
  })

  it('keeps the real Core semantics: unavailable anchor, bounded window and actual next row', () => {
    const producer = rustBlock(readModel, 'pub fn camp_messages_around(')
    const loader = rustBlock(readModel, 'fn load_messages_around(')
    expect(producer).toContain('source_available: anchor_sequence.is_some()')
    expect(producer).toMatch(/SELECT MIN\(sequence\) FROM camp_message/u)
    expect(producer).toContain('next_message_sequence')
    expect(producer).toContain('CAMP_MESSAGE_AROUND_RADIUS')
    expect(loader).toContain('UNION ALL')
    expect(readModel).toMatch(/const CAMP_MESSAGE_AROUND_RADIUS: i64 = 20;/u)
    // Core's own read-model test proves the bounded window is anchor ± 20 and 46 is the next real row.
    expect(readModel).toContain('assert_eq!(around.messages.len(), 41);')
    expect(readModel).toContain('assert_eq!(around.next_message_sequence, Some(46));')
  })
})
