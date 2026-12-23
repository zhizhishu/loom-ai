import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const root = import.meta.dirname
export default defineConfig({
  root, plugins: [react()],
  resolve: { alias: { '@contracts': resolve(root, '../../packages/contracts/src/index.ts'), '@': resolve(root, '../../apps/desktop/src/renderer/src') } },
  build: { outDir: resolve(root, '../../_artifacts/ui-geometry-build'), emptyOutDir: true, cssCodeSplit: true }
})
