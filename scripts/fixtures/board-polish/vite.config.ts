import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: __dirname,
  plugins: [react()],
  build: { outDir: '/tmp/board-polish-dist', emptyOutDir: true },
  resolve: { alias: { '@contracts': '/home/ubuntu/repos/loom-swe3-settings/packages/contracts/src/index.ts', '@': '/home/ubuntu/repos/loom-swe3-settings/apps/desktop/src/renderer/src' } }
})
