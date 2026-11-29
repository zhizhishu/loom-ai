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
