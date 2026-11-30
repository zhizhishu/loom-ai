import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const fixtureRoot = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(fixtureRoot, '../../..')

export default defineConfig({
  root: fixtureRoot,
  plugins: [react()],
  build: { outDir: resolve(fixtureRoot, 'dist'), emptyOutDir: true },
  resolve: { alias: { '@contracts': resolve(repoRoot, 'packages/contracts/src/index.ts'), '@': resolve(repoRoot, 'apps/desktop/src/renderer/src') } }
})
