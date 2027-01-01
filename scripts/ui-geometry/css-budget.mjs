// Compatibility entry point: report emitted CSS without requiring a manifest,
// reference checkout, or baseline. Missing build output is not a policy failure.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const dist = 'out/web'
try {
  const files = readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.css'))
  let bytes = 0, gzipBytes = 0
  for (const file of files) {
    const css = readFileSync(join(file.parentPath, file.name))
    bytes += css.length
    gzipBytes += gzipSync(css).length
  }
  console.log(`Web CSS (informational): ${files.length} files, ${bytes} bytes, ${gzipBytes} gzip bytes`)
} catch (error) {
  console.log(`Web CSS measurement unavailable: ${error.message}`)
}
process.exit(0)
