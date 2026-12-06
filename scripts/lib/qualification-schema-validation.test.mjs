import assert from 'node:assert/strict'
import test from 'node:test'
import {
  qualificationSchemaReference,
  validateQualificationContractSchemaCatalog,
  validateQualificationSchemaCatalog
} from './qualification-schema-validation.mjs'

test('v0.34 schema catalog digests, references, and draft 2020-12 metaschemas compile', () => {
  const catalog = validateQualificationSchemaCatalog()
  assert.equal(catalog.catalogVersion, '1.3.0')
  assert.equal(catalog.schemas.length, 21)
  assert.deepEqual(
    qualificationSchemaReference('judge-evidence-pack.schema.json'),
    {
      artifactId: 'json-schema:judge-evidence-pack:1.0.0',
      schemaId: 'loom.qualification.json-schema',
      schemaVersion: '1.0.0',
      payloadDigest: 'sha256:b43a12fecdd93fdc93d668870681df085820030f18368876ab445c8e752bd3fe'
    }
  )
})

test('cross-version contract schema catalog is independent of frozen history', () => {
  const catalog = validateQualificationContractSchemaCatalog()
  assert.equal(catalog.catalogVersion, '1.8.0')
  assert.deepEqual(catalog.schemas.map((entry) => entry.file), [
    'gather-completion-input-v1.schema.json',
    'gather-completion-input-v2.schema.json',
    'semantic-judge-view-suite-v1.schema.json',
    'tool-interaction-measurement-v1.schema.json',
    'tool-interaction-measurement-v2.schema.json',
    'tool-use-judge-pack-v1.schema.json',
    'tool-use-judge-pack-v2.schema.json',
    'tool-use-judge-configuration-v1.schema.json',
    'tool-use-judge-replica-result-v1.schema.json',
    'tool-use-review-v1.schema.json',
    'resource-measurement-v1.schema.json',
    'paired-collaboration-experiment-v1.schema.json',
    'collaboration-ledger-v1.1.schema.json',
    'semantic-judge-configuration-v1.1.schema.json',
    'semantic-judge-view-suite-v2.schema.json',
    'public-benchmark-report-v2.schema.json'
  ])
})
