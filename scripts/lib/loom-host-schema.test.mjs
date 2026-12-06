import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { CURRENT_HOST_SCHEMA, CURRENT_HOST_MIGRATION, verifyRunningHostSchema } from './loom-host-schema.mjs'

// Wave 3 is zero migration: a fresh data directory is initialized directly at
// one baseline projection schema and records exactly one schema_migration
// receipt. There is no historical 1..244 replay and no older supported pair:
// a database at 188 or older is refused by the product, never upgraded.
assert.equal(CURRENT_HOST_SCHEMA, 189)
assert.equal(CURRENT_HOST_MIGRATION, 245)

async function fixture (t, schema = CURRENT_HOST_SCHEMA,
  receipts = [CURRENT_HOST_MIGRATION], contractVersion = 'v1.72') {
  const dir = await mkdtemp(join(tmpdir(), 'loom-host-schema-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'rovai.sqlite')
  const database = new DatabaseSync(path)
  database.exec('CREATE TABLE rovai_data_contract(singleton INTEGER, contract_version TEXT, projection_schema_version INTEGER, classifier_version INTEGER); CREATE TABLE schema_migration(version INTEGER PRIMARY KEY)')
  database.prepare('INSERT INTO rovai_data_contract VALUES(1, ?, ?, 1)').run(contractVersion, schema)
  for (const receipt of receipts) database.prepare('INSERT INTO schema_migration VALUES(?)').run(receipt)
  database.close()
  const methods = []
  return { path, methods, request: async method => {
    methods.push(method)
    return { core: { ok: true, version: 'test-embedded' }, database: { ok: true, path } }
  } }
}

test('the running Host zero-migration baseline is verified read-only, with no runtime or standalone Core calls', async t => {
  const f = await fixture(t)
  const before = await readFile(f.path)
  const evidence = await verifyRunningHostSchema({ request: f.request, databasePath: f.path })
  assert.equal(evidence.verified, true)
  assert.equal(evidence.contractVersion, 'v1.72')
  assert.equal(evidence.projectionSchema, 189)
  assert.deepEqual(evidence.migrationReceipts, [245])
  assert.equal(evidence.latestMigrationVersion, 245)
  assert.equal(evidence.baselineOnly, true)
  assert.equal(evidence.source, 'running-host-health-and-read-only-database')
  assert.deepEqual(f.methods, ['health.check'])
  assert.deepEqual(await readFile(f.path), before)
})

test('only the current 189/245 baseline is a supported pair', async t => {
  const f = await fixture(t)
  for (const [expectedProjectionSchema, expectedMigrationVersion] of
    [[185, 235], [186, 236], [187, 237], [187, 241], [188, 244], [189, 244], [188, 245], [189, 241], [246, 245]]) {
    await assert.rejects(verifyRunningHostSchema({ request: f.request, databasePath: f.path,
      expectedProjectionSchema, expectedMigrationVersion }),
    error => error.hostSchema.verified === false && /zero-migration baseline 189\/245/.test(error.message))
  }
  // The pair check runs before any Host call, so a stale expectation never probes.
  assert.deepEqual(f.methods, [])
})

test('a historical receipt chain is refused even when the marker and newest receipt are current', async t => {
  const chained = await fixture(t, 189, [235, 236, 244, 245])
  await assert.rejects(verifyRunningHostSchema({ request: chained.request, databasePath: chained.path }), error => {
    assert.equal(error.hostSchema.projectionSchema, 189)
    assert.equal(error.hostSchema.latestMigrationVersion, 245)
    assert.deepEqual(error.hostSchema.migrationReceipts, [235, 236, 244, 245])
    assert.equal(error.hostSchema.baselineOnly, false)
    return /only schema_migration receipt/.test(error.message)
  })
  const staleReceipt = await fixture(t, 189, [244])
  await assert.rejects(verifyRunningHostSchema({ request: staleReceipt.request, databasePath: staleReceipt.path }),
    /migration history differs/)
  const noReceipt = await fixture(t, 189, [])
  await assert.rejects(verifyRunningHostSchema({ request: noReceipt.request, databasePath: noReceipt.path }), error =>
    error.hostSchema.latestMigrationVersion === null && /migration history differs/.test(error.message))
})

test('an old marker or a different data contract cannot pass as the baseline', async t => {
  const old = await fixture(t, 188, [245])
  await assert.rejects(verifyRunningHostSchema({ request: old.request, databasePath: old.path }),
    /old or unexpected projection schema/)
  const contract = await fixture(t, 189, [245], 'v1.71')
  await assert.rejects(verifyRunningHostSchema({ request: contract.request, databasePath: contract.path }),
    /data contract differs/)
})

test('health from a different database cannot validate the selected isolated Host', async t => {
  const expected = await fixture(t), foreign = await fixture(t)
  await assert.rejects(verifyRunningHostSchema({ request: foreign.request, databasePath: expected.path }),
    /different database/)
})

test('an unhealthy or unidentified running Host is refused before the database is read', async t => {
  const f = await fixture(t)
  for (const reply of [
    { core: { ok: false }, database: { ok: true, path: f.path } },
    { core: { ok: true }, database: { ok: false, path: f.path } },
    { core: { ok: true }, database: { ok: true, path: 'relative/rovai.sqlite' } }
  ]) {
    await assert.rejects(verifyRunningHostSchema({ request: async () => reply, databasePath: f.path }))
  }
  await assert.rejects(verifyRunningHostSchema({ request: f.request, databasePath: 'relative/rovai.sqlite' }),
    /explicitly selected/)
})
