import { chmodSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The WebUI is a static asset tree, not a private artifact: the packaged bytes
 * must stay readable by an unprivileged runtime identity (the container runs as
 * uid 10001), whatever umask produced them. Vite creates its output directory
 * with mkdtempSync (0700), and cpSync preserves that mode, so normalize it here.
 */
export function makeWebUiWorldReadable(directory) {
  chmodSync(directory, 0o755)
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) makeWebUiWorldReadable(join(directory, entry.name))
    else if (entry.isFile()) chmodSync(join(directory, entry.name), 0o644)
    else throw new Error('Server WebUI may contain only regular files and directories')
  }
}

/**
 * Managed runtime trees contain executable files whose modes must be preserved,
 * but their directories are public package structure rather than private state.
 * A runtime staged from a private checkout or artifact cache can otherwise carry
 * 0700 directories into the container image, where uid 10001 cannot even reach
 * the verified Pi launcher. Normalize only directory traversal bits here; file
 * executable bits stay exactly as the runtime packager produced them.
 */
export function makeRuntimeDirectoriesTraversable(directory) {
  chmodSync(directory, 0o755)
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) makeRuntimeDirectoriesTraversable(join(directory, entry.name))
    else if (!entry.isFile()) throw new Error('Server runtime tree may contain only regular files and directories')
  }
}
