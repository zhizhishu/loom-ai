export const RELEASE_NOTES_FILE = 'build/release-notes.md'
export const RELEASE_METADATA_FILE = 'build/release-metadata.json'
export const MAX_RELEASE_NOTES_LENGTH = 100_000

export function configuredReleaseNotesFile(packageMetadata) {
  const configured = packageMetadata?.build?.releaseInfo?.releaseNotesFile
  if (configured !== RELEASE_NOTES_FILE) {
    throw new Error(
      `build.releaseInfo.releaseNotesFile must be ${JSON.stringify(RELEASE_NOTES_FILE)}`
    )
  }
  return configured
}

export function validateReleaseNotesSource(releaseNotes, version) {
  if (typeof releaseNotes !== 'string' || releaseNotes.trim().length === 0) {
    throw new Error('release notes source must be a non-empty UTF-8 document')
  }
  if (releaseNotes.length > MAX_RELEASE_NOTES_LENGTH) {
    throw new Error(`release notes source exceeds ${MAX_RELEASE_NOTES_LENGTH} characters`)
  }

  const lines = releaseNotes.split('\n')
  const headingIndex = lines.findIndex((line) => line.trim().length > 0)
  const firstNonEmptyLine = lines[headingIndex]
  const expectedHeading = `# LOOM v${version}`
  if (firstNonEmptyLine !== expectedHeading) {
    throw new Error(`release notes must begin with ${JSON.stringify(expectedHeading)}`)
  }
  if (lines.slice(headingIndex + 1).join('\n').trim().length === 0) {
    throw new Error('release notes must include content after the version heading')
  }
  return releaseNotes
}

const WORKSPACE_PACKAGE_HEADER = /^[ \t]*\[[ \t]*workspace\.package[ \t]*\][ \t]*(?:#.*)?$/u

/**
 * workspace 的 crate 版本必须与 package.json 全等：只改一处的版本提升会让 Cargo crate 与 App 各报一版。
 * 只认 `[workspace.package]` 段（从段头到下一个表头），不读 `[profile.*]`、依赖段或任何子 crate 里的 version。
 */
export function validateCargoWorkspaceVersion(cargoTomlSource, version) {
  if (typeof cargoTomlSource !== 'string' || cargoTomlSource.trim().length === 0) {
    throw new Error('Cargo.toml source must be a non-empty UTF-8 document')
  }
  const lines = cargoTomlSource.split(/\r?\n/u)
  const headerIndex = lines.findIndex((line) => WORKSPACE_PACKAGE_HEADER.test(line))
  if (headerIndex < 0) {
    throw new Error('Cargo.toml must declare a [workspace.package] section')
  }
  const nextHeaderIndex = lines.findIndex((line, index) => index > headerIndex && /^[ \t]*\[/u.test(line))
  const section = lines.slice(headerIndex + 1, nextHeaderIndex < 0 ? lines.length : nextHeaderIndex).join('\n')
  const declared = section.match(/^[ \t]*version[ \t]*=[ \t]*"([^"]*)"/mu)
  if (!declared) {
    throw new Error('Cargo.toml [workspace.package] must declare version = "..."')
  }
  if (declared[1] !== version) {
    throw new Error(
      `Cargo.toml [workspace.package] version ${JSON.stringify(declared[1])} must match package version ${JSON.stringify(version)}`
    )
  }
  return declared[1]
}

export function validateReleaseMetadataSource(metadata, version) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error(`${RELEASE_METADATA_FILE} must contain a JSON object`)
  }
  if (metadata.version !== version) {
    throw new Error(`${RELEASE_METADATA_FILE} must match package version ${version}`)
  }
  const date = metadata.releaseDate
  if (typeof date !== 'string' || !Number.isFinite(Date.parse(date))
    || new Date(date).toISOString() !== date) {
    throw new Error(`${RELEASE_METADATA_FILE} must contain a canonical UTC releaseDate`)
  }
  return metadata
}

export function assertUpdateInfoReleaseNotes({
  updateInfo,
  releaseNotes,
  version,
  manifestName
}) {
  const expected = validateReleaseNotesSource(releaseNotes, version)
  if (typeof updateInfo?.releaseNotes !== 'string') {
    throw new Error(`${manifestName} has no releaseNotes`)
  }
  if (updateInfo.releaseNotes !== expected) {
    throw new Error(`${manifestName} releaseNotes differ from ${RELEASE_NOTES_FILE}`)
  }
}
