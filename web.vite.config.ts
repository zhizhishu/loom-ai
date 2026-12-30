import { resolve } from 'node:path'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'
import { createHash } from 'node:crypto'
import react from '@vitejs/plugin-react'

const githubSha = process.env.GITHUB_SHA ?? ''
const webBuildCommit = /^[0-9a-f]{40}$/u.test(githubSha) ? githubSha.slice(0, 8) : null

const PDFJS_ASSETS: readonly [string, string][] = [
  ['legacy/build/pdf.worker.min.mjs', 'pdf.worker.min.mjs'],
  ['cmaps', 'cmaps'],
  ['standard_fonts', 'standard_fonts'],
  ['wasm', 'wasm'],
  ['iccs', 'iccs']
]

function pdfjsWebAssets(): Plugin {
  return {
    name: 'loom-pdfjs-web-assets',
    apply: 'build',
    async writeBundle(options) {
      if (!options.dir) return
      const sourceRoot = resolve(import.meta.dirname, 'node_modules/pdfjs-dist')
      const targetRoot = resolve(options.dir, 'pdfjs')
      if (!existsSync(sourceRoot)) return
      await rm(targetRoot, { recursive: true, force: true })
      await mkdir(targetRoot, { recursive: true })
      for (const [src, dst] of PDFJS_ASSETS) {
        const from = resolve(sourceRoot, src)
        if (!existsSync(from)) throw new Error(`pdfjs-dist is missing required asset: ${src}`)
        await cp(from, resolve(targetRoot, dst), { recursive: true })
      }
    }
  }
}

// Only emitted, content-addressed build outputs enter the cache inventory.
// Public/copied files and page entries do not gain caching from their directory.
function assetCacheManifest(): Plugin {
  return { name: 'loom-asset-cache-manifest', apply: 'build', enforce: 'post', writeBundle: {
    order: 'post', async handler(options, bundle) {
      if (!options.dir) throw new Error('Web build requires an output directory')
      const files: Record<string, string> = {}
      for (const output of Object.values(bundle)) {
        if (!/^assets\/[^/]+-[\w-]{8}\.[\w.]+$/.test(output.fileName)) continue
        // Vite finalizes preload references during generateBundle. Hash the
        // written bytes after that phase, not an earlier chunk representation.
        files[output.fileName] = createHash('sha256').update(await readFile(resolve(options.dir, output.fileName))).digest('hex')
      }
      await writeFile(resolve(options.dir, 'asset-cache.json'), JSON.stringify(files))
    }
  } }
}

export default defineConfig({
  root: resolve(import.meta.dirname, 'apps/web'),
  plugins: [react(), pdfjsWebAssets(), assetCacheManifest()],
  define: webBuildCommit ? { __LOOM_WEB_BUILD_COMMIT__: JSON.stringify(webBuildCommit) } : {},
  resolve: { alias: { '@contracts': resolve(import.meta.dirname, 'packages/contracts/src/index.ts') } },
  build: { outDir: resolve(import.meta.dirname, 'out/web'), emptyOutDir: true }
})
