import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: __dirname,
  plugins: [react()],
  build: { outDir: '/tmp/pi-shot-after-dist', emptyOutDir: true },
  resolve: { alias: { '@': '/home/ubuntu/repos/loom-swe3-settings/apps/desktop/src/renderer/src' } }
})
