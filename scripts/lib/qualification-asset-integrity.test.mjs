import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import test from 'node:test'

const root = resolve(import.meta.dirname, '../..')
const digest = (bytes) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`

// Deliberately independent of Ajv: relocation must preserve catalog bytes and
// every local reference even on a checkout without node_modules.
for (const version of ['v0.34', 'v0.36', 'v0.53']) {
  test(`${version} relocated schema catalog hashes and relative $ref closure`, async () => {
    const directory = resolve(root, 'qualification/schemas', version)
    const catalog = version === 'v0.53'
      ? { schemas: [
        { file: 'benchmark-run-v3.schema.json' },
        { file: 'benchmark-comparison-v1.schema.json' }
      ] }
      : JSON.parse(await readFile(resolve(directory, 'schema-catalog.json'), 'utf8'))
    assert.ok(catalog.schemas.length > 0)
    const loaded = new Map()
    const load = async (file) => {
      if (!loaded.has(file)) loaded.set(file, JSON.parse(await readFile(file, 'utf8')))
      return loaded.get(file)
    }
    for (const entry of catalog.schemas) {
      const file = resolve(directory, entry.file)
      const bytes = await readFile(file)
      if (entry.digest) assert.equal(digest(bytes), entry.digest, entry.file)
      if (entry.schemaUri) assert.equal((await load(file)).$id, entry.schemaUri, entry.file)
    }
    const visited = new Set()
    const visit = async (file) => {
      if (visited.has(file)) return
      visited.add(file)
      const schema = await load(file)
      const inspect = async (value) => {
        if (!value || typeof value !== 'object') return
        if (typeof value.$ref === 'string') {
          const [relative, fragment = ''] = value.$ref.split('#')
          assert.doesNotMatch(relative, /^[a-z][a-z0-9+.-]*:/i, 'schema refs must stay locally resolvable')
          const targetFile = relative ? resolve(dirname(file), decodeURIComponent(relative)) : file
          let target = await load(targetFile)
          if (fragment) {
            assert.ok(fragment.startsWith('/'), `unsupported JSON Pointer: ${value.$ref}`)
            for (const token of decodeURIComponent(fragment).slice(1).split('/')) {
              const key = token.replaceAll('~1', '/').replaceAll('~0', '~')
              assert.ok(target && Object.hasOwn(target, key), `missing ${value.$ref} in ${file}`)
              target = target[key]
            }
          }
          await visit(targetFile)
        }
        for (const child of Object.values(value)) await inspect(child)
      }
      await inspect(schema)
    }
    for (const entry of catalog.schemas) await visit(resolve(directory, entry.file))
  })
}

test('Rust evidence include_bytes paths exist and pinned revisions match raw bytes', async () => {
  const sourceFile = resolve(root, 'crates/loom-core/src/runtime_platform_admission.rs')
  const source = await readFile(sourceFile, 'utf8')
  const constants = new Map([...source.matchAll(/pub const (\w+_EVIDENCE_REVISION): &str =\s*"(sha256:[a-f0-9]{64})"/g)]
    .map((match) => [match[1], match[2]]))
  const bound = new Set()
  for (const match of source.matchAll(/(\w+_EVIDENCE_REVISION),\s*include_bytes!\(\s*"([^"]+)"/g)) {
    const bytes = await readFile(resolve(dirname(sourceFile), match[2]))
    assert.equal(digest(bytes), constants.get(match[1]), match[1])
    bound.add(match[1])
  }
  for (const match of source.matchAll(/let (\w+) = Sha256::digest\(include_bytes!\(\s*"([^"]+)"\s*\)\);\s*assert_eq!\(\s*(\w+_EVIDENCE_REVISION),/g)) {
    const bytes = await readFile(resolve(dirname(sourceFile), match[2]))
    assert.equal(digest(bytes), constants.get(match[3]), match[3])
    bound.add(match[3])
  }
  assert.equal(bound.size, constants.size, 'every Rust pinned revision must be checked')
  for (const match of source.matchAll(/include_bytes!\(\s*"([^"]+)"/g)) {
    await readFile(resolve(dirname(sourceFile), match[1]))
  }
})

test('relocated Zcode evidence retains the qualification source hash', async () => {
  const qualification = JSON.parse(await readFile(resolve(root, 'qualification/runtime-platform/macos-arm64-zcode-v1.json'), 'utf8'))
  const { source, sourceSha256 } = qualification.qualificationBasis
  assert.ok(source.startsWith('qualification/runtime-platform/evidence/'))
  const bytes = await readFile(resolve(root, source))
  assert.equal(digest(bytes), `sha256:${sourceSha256}`)
})
