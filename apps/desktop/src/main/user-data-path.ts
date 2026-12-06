import { join } from 'node:path'

/**
 * Managed on-disk userData root. It is one layer below Electron's `appData`
 * directory, so the existing `Core/`, `runtime-files/` and store layout keeps its
 * nesting. The Windows `%LOCALAPPDATA%` managed root is the same single name.
 */
export const USER_DATA_DIRECTORY_NAME = 'LOOM'

/**
 * Resolve the only admitted userData directory: the current LOOM root, or none
 * at all when `--user-data-dir` already pinned an explicit path.
 *
 * No other directory is probed, adopted, migrated, rewritten or removed. Old
 * product directories are ignored on purpose: this build starts from a fresh
 * LOOM location instead of inheriting or cleaning foreign state.
 */
export function managedUserDataPath(
  appDataPath: string,
  hasExplicitUserDataPath: boolean
): string | null {
  if (hasExplicitUserDataPath) return null
  return join(appDataPath, USER_DATA_DIRECTORY_NAME)
}
