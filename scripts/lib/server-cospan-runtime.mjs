import { cpSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

// Core resolves src/native-stdio.mjs relative to the vendored CLI entry.
export function stageCospanRuntime(repository, destination) {
  const dist = join(destination, 'runtime/cospan')
  mkdirSync(dist, { recursive: true })
  for (const member of ['bin', 'src', 'package.json', 'LICENSE']) {
    cpSync(join(repository, 'third-party/cospan', member), join(dist, member), { recursive: true })
  }
}
