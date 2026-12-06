// Acceptance-only verification of the Core embedded in the running Host.
// No standalone Core executable or user configuration is changed here.
import assert from 'node:assert/strict'
import { realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Wave 3 is zero migration: a fresh data directory is created directly at this
// projection schema and records exactly one baseline receipt. A database at 188
// or older is refused by the product instead of upgraded, so no older pair is a
// supported acceptance source any more.
export const CURRENT_HOST_SCHEMA = 189
export const CURRENT_HOST_MIGRATION = 245

export async function verifyRunningHostSchema ({ request, databasePath,
  expectedProjectionSchema = CURRENT_HOST_SCHEMA, expectedMigrationVersion = CURRENT_HOST_MIGRATION }) {
  const evidence = { source: 'running-host-health-and-read-only-database', readOnly: true,
    expectedProjectionSchema, expectedMigrationVersion, verified: false }
  try {
    assert.ok(expectedProjectionSchema === CURRENT_HOST_SCHEMA && expectedMigrationVersion === CURRENT_HOST_MIGRATION,
      `this acceptance requires the current zero-migration baseline ${CURRENT_HOST_SCHEMA}/${CURRENT_HOST_MIGRATION}; older databases are refused, never migrated`)
    assert.ok(typeof databasePath === 'string' && isAbsolute(databasePath),
      'the isolated Host database path must be explicitly selected')
    const health = await request('health.check', {})
    assert.equal(health?.core?.ok, true, 'the running Host Core must be healthy')
    assert.equal(health?.database?.ok, true, 'the running Host database must be healthy')
    assert.ok(typeof health.database.path === 'string' && isAbsolute(health.database.path),
      'the running Host must report its actual database')
    const expectedPath = await realpath(databasePath)
    const actualPath = await realpath(health.database.path)
    evidence.databasePath = actualPath
    evidence.coreVersion = health.core.version ?? null
    assert.equal(actualPath, expectedPath, 'the running Host opened a different database')
    const database = new DatabaseSync(actualPath, { readOnly: true })
    try {
      database.exec('PRAGMA query_only = ON; BEGIN')
      const marker = database.prepare(
        'SELECT contract_version, projection_schema_version, classifier_version FROM rovai_data_contract WHERE singleton = 1'
      ).get()
      const receipts = database.prepare('SELECT version FROM schema_migration ORDER BY version').all()
      evidence.contractVersion = marker?.contract_version ?? null
      evidence.projectionSchema = marker?.projection_schema_version ?? null
      evidence.classifierVersion = marker?.classifier_version ?? null
      evidence.migrationReceipts = receipts.map(row => row.version)
      evidence.latestMigrationVersion = receipts.at(-1)?.version ?? null
      // The baseline is created directly; there is no historical 1..244 replay.
      evidence.baselineOnly = receipts.length === 1 && receipts[0]?.version === CURRENT_HOST_MIGRATION
      assert.equal(evidence.contractVersion, 'v1.72', 'the running Host data contract differs from the current source')
      assert.equal(evidence.projectionSchema, expectedProjectionSchema,
        'the running Host uses an old or unexpected projection schema')
      assert.equal(evidence.latestMigrationVersion, expectedMigrationVersion,
        'the running Host migration history differs from the current source')
      assert.equal(evidence.baselineOnly, true,
        `the zero-migration baseline must be the only schema_migration receipt (${CURRENT_HOST_MIGRATION})`)
      evidence.verified = true
      database.exec('COMMIT')
    } finally { database.close() }
    return evidence
  } catch (error) {
    error.hostSchema = evidence
    throw error
  }
}
