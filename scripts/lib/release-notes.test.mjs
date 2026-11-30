import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test from 'node:test'
import {
  MAX_RELEASE_NOTES_LENGTH,
  RELEASE_METADATA_FILE,
  RELEASE_NOTES_FILE,
  assertUpdateInfoReleaseNotes,
  configuredReleaseNotesFile,
  validateCargoWorkspaceVersion,
  validateReleaseNotesSource,
  validateReleaseMetadataSource
} from './release-notes.mjs'

const VERSION = '0.0.3'
const NOTES = '# LOOM v0.0.3\n\n## Fixed\n\n- Reliable updates\n'

test('repository release notes are present and bound to the package version', async () => {
  const root = resolve(import.meta.dirname, '../..')
  const packageMetadata = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
  const releaseNotesFile = configuredReleaseNotesFile(packageMetadata)
  const releaseNotes = await readFile(resolve(root, releaseNotesFile), 'utf8')
  const releaseMetadata = JSON.parse(await readFile(resolve(root, RELEASE_METADATA_FILE), 'utf8'))

  assert.equal(
    validateReleaseNotesSource(releaseNotes, packageMetadata.version),
    releaseNotes
  )
  assert.equal(
    validateReleaseMetadataSource(releaseMetadata, packageMetadata.version),
    releaseMetadata
  )
})

test('requires the Cargo workspace version to equal the package version', () => {
  const cargoToml = [
    '[workspace]',
    'members = ["crates/rovai-core"]',
    'resolver = "3"',
    '',
    '[workspace.package]',
    'version = "0.1.0"',
    'edition = "2024"',
    '',
    '[profile.dev]',
    'debug = false'
  ].join('\n')

  assert.equal(validateCargoWorkspaceVersion(cargoToml, '0.1.0'), '0.1.0')
  assert.throws(() => validateCargoWorkspaceVersion(cargoToml, '0.1.1'), /must match package version/)
  assert.throws(() => validateCargoWorkspaceVersion(cargoToml, '0.5.1'), /must match package version/)
})

test('reads the version only from the [workspace.package] table', () => {
  const cargoToml = [
    '[package]',
    'name = "rovai-core"',
    'version = "9.9.9"',
    '',
    '[workspace.dependencies]',
    'serde = { version = "1.0.219" }',
    '',
    '[profile.release]',
    'version = "8.8.8"',
    '',
    '[workspace.package]',
    'edition = "2024"',
    '# 注释里的 version = "7.7.7" 不是声明',
    'version = "0.1.0"',
    '',
    '[[bin]]',
    'name = "rovai-host"'
  ].join('\n')

  // 其它表（包里、依赖表、profile）里的 version 既不能冒充声明，也不能让本段解析落到后面的表。
  assert.equal(validateCargoWorkspaceVersion(cargoToml, '0.1.0'), '0.1.0')
  for (const decoy of ['9.9.9', '8.8.8', '7.7.7']) {
    assert.throws(() => validateCargoWorkspaceVersion(cargoToml, decoy), /must match package version/)
  }
  // 段内没有声明时必须报错，不能回落到别的表的 version。
  assert.throws(
    () => validateCargoWorkspaceVersion(
      '[workspace.package]\nedition = "2024"\n\n[dependencies]\nversion = "0.1.0"',
      '0.1.0'
    ),
    /must declare version/
  )
  assert.throws(
    () => validateCargoWorkspaceVersion('[workspace]\nmembers = []\n', '0.1.0'),
    /must declare a \[workspace\.package\] section/
  )
  assert.throws(() => validateCargoWorkspaceVersion('  \n', '0.1.0'), /non-empty/)
})

test('repository Cargo workspace version matches the package version', async () => {
  const root = resolve(import.meta.dirname, '../..')
  const packageMetadata = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
  const cargoManifest = await readFile(resolve(root, 'Cargo.toml'), 'utf8')

  assert.equal(
    validateCargoWorkspaceVersion(cargoManifest, packageMetadata.version),
    packageMetadata.version
  )
})

test('release metadata rejects stale versions and non-canonical dates', () => {
  const metadata = { version: VERSION, releaseDate: '2026-08-25T09:30:00.000Z' }
  assert.equal(validateReleaseMetadataSource(metadata, VERSION), metadata)
  assert.throws(() => validateReleaseMetadataSource(metadata, '0.0.4'), /match package version/)
  assert.throws(() => validateReleaseMetadataSource({ ...metadata, releaseDate: '2026-02-30T09:30:00.000Z' }, VERSION), /canonical UTC/)
  assert.throws(() => validateReleaseMetadataSource({ ...metadata, releaseDate: '2026-08-25' }, VERSION), /canonical UTC/)
})

test('accepts configured release notes that exactly match the update manifest', () => {
  const packageMetadata = {
    build: { releaseInfo: { releaseNotesFile: RELEASE_NOTES_FILE } }
  }

  assert.equal(configuredReleaseNotesFile(packageMetadata), RELEASE_NOTES_FILE)
  assert.equal(validateReleaseNotesSource(NOTES, VERSION), NOTES)
  assert.doesNotThrow(() => assertUpdateInfoReleaseNotes({
    updateInfo: { releaseNotes: NOTES },
    releaseNotes: NOTES,
    version: VERSION,
    manifestName: 'latest.yml'
  }))
})

test('rejects a missing or different configured release notes source', () => {
  assert.throws(
    () => configuredReleaseNotesFile({ build: {} }),
    /releaseNotesFile must be/
  )
  assert.throws(
    () => configuredReleaseNotesFile({
      build: { releaseInfo: { releaseNotesFile: 'release-notes.md' } }
    }),
    /releaseNotesFile must be/
  )
})

test('rejects empty, oversized, and stale-version release notes', () => {
  assert.throws(
    () => validateReleaseNotesSource('  \n', VERSION),
    /non-empty/
  )
  assert.throws(
    () => validateReleaseNotesSource(`${NOTES}${'x'.repeat(MAX_RELEASE_NOTES_LENGTH)}`, VERSION),
    /exceeds/
  )
  assert.throws(
    () => validateReleaseNotesSource('# LOOM v0.0.2\n', VERSION),
    /LOOM v0\.0\.3/
  )
  assert.throws(
    () => validateReleaseNotesSource('# LOOM v0.0.3\n', VERSION),
    /include content/
  )
})

test('rejects missing or changed manifest release notes', () => {
  assert.throws(
    () => assertUpdateInfoReleaseNotes({
      updateInfo: {},
      releaseNotes: NOTES,
      version: VERSION,
      manifestName: 'latest-mac.yml'
    }),
    /latest-mac\.yml has no releaseNotes/
  )
  assert.throws(
    () => assertUpdateInfoReleaseNotes({
      updateInfo: { releaseNotes: `${NOTES}\n` },
      releaseNotes: NOTES,
      version: VERSION,
      manifestName: 'latest-mac.yml'
    }),
    /differ from build\/release-notes\.md/
  )
})
