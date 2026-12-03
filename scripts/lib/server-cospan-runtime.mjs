import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

// Core resolves src/native-stdio.mjs (Codex) and src/dsh-native-stdio.mjs (DSH)
// relative to the vendored CLI entry, so copying `src/` stages both relays.
export function stageCospanRuntime(repository, destination) {
  // Refuse incomplete native or managed transports before creating the package.
  for (const entry of ['bin/cospan.mjs', 'src/native-stdio.mjs', 'src/dsh-native-stdio.mjs',
    'src/job-worker.mjs', 'src/managed-contract.mjs', 'src/stream-worker.mjs']) {
    if (!existsSync(join(repository, 'third-party/cospan', entry))) {
      throw new Error(`cospan runtime is missing ${entry}`)
    }
  }
  const dist = join(destination, 'runtime/cospan')
  mkdirSync(dist, { recursive: true })
  for (const member of ['bin', 'src', 'package.json', 'LICENSE']) {
    cpSync(join(repository, 'third-party/cospan', member), join(dist, member), { recursive: true })
  }
}
