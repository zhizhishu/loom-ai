import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

// Core resolves src/native-stdio.mjs (Codex) and src/dsh-native-stdio.mjs (DSH)
// relative to the vendored CLI entry, so copying `src/` stages both relays.
export function stageCospanRuntime(repository, destination) {
  // A checkout that lost the DSH relay must fail the build here instead of
  // shipping a package whose native transport can only fail closed at runtime.
  if (!existsSync(join(repository, 'third-party/cospan/src/dsh-native-stdio.mjs'))) {
    throw new Error('cospan runtime is missing src/dsh-native-stdio.mjs')
  }
  const dist = join(destination, 'runtime/cospan')
  mkdirSync(dist, { recursive: true })
  for (const member of ['bin', 'src', 'package.json', 'LICENSE']) {
    cpSync(join(repository, 'third-party/cospan', member), join(dist, member), { recursive: true })
  }
}
