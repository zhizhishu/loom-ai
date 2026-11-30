import { chmodSync, copyFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The first renamed release can be offered to a pre-rename Server whose
// embedded updater still validates and launches rovai-server/rovai-host/rovai.
// Those old programs cannot be changed retroactively, so the package carries
// compatibility entry points beside the canonical loom-* programs. Unix can use
// tiny exec wrappers; Windows requires real PE copies because it does not use
// shebangs. The archive/install wire names stay unchanged.
export function installPreRenameProgramAliases(destination, target) {
  const suffix = target.executableSuffix
  const aliases = [
    ['loom-server', 'rovai-server'],
    ['loom-host', 'rovai-host'],
    ['loom', 'rovai']
  ]
  for (const [current, legacy] of aliases) {
    const currentPath = join(destination, `${current}${suffix}`)
    const legacyPath = join(destination, `${legacy}${suffix}`)
    if (target.platform === 'win32') {
      copyFileSync(currentPath, legacyPath)
      continue
    }
    const rewrite = legacy === 'rovai' ? 'cat' : `sed 's/^${current} /${legacy} /'`
    writeFileSync(legacyPath, `#!/bin/sh
self=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
if [ "\${1-}" = --version ]; then
  output=$("$self/${current}" --version) || exit $?
  printf '%s\\n' "$output" | ${rewrite}
else
  exec "$self/${current}" "$@"
fi
`)
    chmodSync(legacyPath, 0o755)
  }
}
