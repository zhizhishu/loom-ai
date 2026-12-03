// Thin evidence adapter for LOOM's gzip JSON export and optional ZIP delivery.
// Contract: crates/loom-web/src/tenants.rs BUSINESS_TABLES/BUSINESS_FILE_ROOTS.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { SECRET_MARKERS } from './manifest.mjs'

export const BUSINESS_TABLES = ['camp', 'camp_member', 'conversation', 'camp_message', 'conversation_message', 'memory', 'memory_revision', 'task', 'message_attachment']
const FILE_ROOTS = ['attachments', 'camp-files']
const safePath = path => typeof path === 'string' && path.length > 0 && !path.startsWith('/') && !path.includes('\\') && !path.split('/').some(part => part === '..' || part === '.') && !/^[a-z]:/i.test(path)
export function exportFormat(bytes) {
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return 'gzip'
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return 'zip'
  throw Error('Export must be gzip JSON (.export.json.gz) or ZIP')
}
export async function inspectExport(c, path, inspection) {
  const format = exportFormat(await readFile(path))
  const needles = [...SECRET_MARKERS, ...c.secrets, 'password_hash', 'web_auth', 'runtime_common_environment']
  const credentialFree = payload => assert.ok(!needles.some(needle => payload.includes(needle)), 'Credential-free archive required')
  let raw, roots
  if (format === 'gzip') {
    await c.terminalCommand('gzip', ['-t', path], 'GZIP-TEST')
    const result = await c.exec('gunzip', ['-c', path]); assert.equal(result.code, 0, 'gunzip must succeed')
    raw = result.stdout
    // stdin carries the real gunzip output; no shell interpolation or echo of data.
    const filter = `(.sqlite.tables | map(.table) | sort) == ${JSON.stringify([...BUSINESS_TABLES].sort())} and any(.sqlite.tables[]; .table == "camp" and any(.rows[]; .title == "验收房间 A")) and ([.files[].path | split("/")[0]] | unique | sort) == ["attachments","camp-files"]`
    // The cast proves the real gunzip -> jq pipeline without printing business data.
    const shellQuote = value => `'${value.replace(/'/g, `'"'"'`)}'`
    await c.terminalCommand('/bin/sh', ['-c', `set -eu; gzip -t ${shellQuote(path)}; gunzip -c ${shellQuote(path)} | jq -e ${shellQuote(filter)}`], 'GZIP-JQ')
    const jq = await c.exec('jq', ['-e', filter], { input: raw }); assert.equal(jq.code, 0, 'gzip JSON must satisfy the strict export schema')
    credentialFree(raw)
    const data = JSON.parse(raw)
    assert.ok(Array.isArray(data.files), 'Business file list missing')
    assert.ok(data.files.every(file => safePath(file.path)), 'Unsafe export file path')
    roots = [...new Set(data.files.map(file => file.path.split('/')[0]))].sort()
    // Inline payloads are base64 in production: scan decoded content as well.
    for (const file of data.files) if (file.inlineBase64 != null || file.inline_base64 != null) {
      const encoded = file.inlineBase64 ?? file.inline_base64
      assert.equal(typeof encoded, 'string', 'Invalid inline file content')
      credentialFree(Buffer.from(encoded, 'base64').toString('utf8'))
    }
  } else {
    if (!inspection || typeof inspection.entry !== 'string' || typeof inspection.jqFilter !== 'string')
      throw Object.assign(Error('Supply zipInspection {entry, jqFilter} for the shipped ZIP schema'), { blocked: true })
    await c.terminalCommand('unzip', ['-l', path], 'ZIP-LIST')
    await c.terminalCommand('unzip', ['-t', path], 'ZIP-TEST')
    const listing = await c.exec('unzip', ['-Z1', path]); assert.equal(listing.code, 0)
    const entries = listing.stdout.trim().split(/\r?\n/).filter(Boolean)
    assert.ok(entries.every(safePath), 'Unsafe ZIP path')
    assert.ok(entries.every(entry => entry.includes('/')), 'ZIP contains a file outside the two business file roots')
    roots = [...new Set(entries.map(entry => entry.split('/')[0]))].sort()
    const extracted = await c.exec('unzip', ['-p', path, inspection.entry]); assert.equal(extracted.code, 0)
    raw = extracted.stdout
    const jq = await c.exec('jq', ['-e', inspection.jqFilter], { input: raw }); assert.equal(jq.code, 0, 'ZIP schema assertion must pass')
    for (const entry of entries.filter(entry => !entry.endsWith('/'))) {
      const payload = await c.exec('unzip', ['-p', path, entry]); assert.equal(payload.code, 0)
      credentialFree(payload.stdout)
    }
  }
  assert.deepEqual(roots, FILE_ROOTS, 'Strict export must contain exactly two business file roots')
  const data = JSON.parse(raw), business = data.sqlite?.tables ?? data.tables
  assert.ok(Array.isArray(business), 'Business table snapshot missing')
  assert.deepEqual(business.map(table => table.table ?? table.name).sort(), [...BUSINESS_TABLES].sort(), 'Export must equal the nine-table business allowlist')
  assert.ok(business.some(table => (table.table ?? table.name) === 'camp' && table.rows?.some(row => row.title === '验收房间 A')), 'Export must contain camp.title for the member own room')
  return { data, business, roots, format }
}
