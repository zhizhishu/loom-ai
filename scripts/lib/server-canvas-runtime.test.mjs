import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { spawnSync } from 'node:child_process'
import { stageCanvasRuntime } from './server-canvas-runtime.mjs'

test('staged Canvas compiles using only its production closure outside the checkout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'loom-canvas-release-'))
  try {
    stageCanvasRuntime(resolve(import.meta.dirname, '../..'), root)
    const require = createRequire(join(root, 'package.json'))
    for (const name of ['esbuild', 'react', 'react-dom', 'scheduler']) {
      assert.ok(require.resolve(`${name}/package.json`).startsWith(root))
    }
    const input = join(root, 'demo.canvas.tsx')
    const output = join(root, 'demo.html')
    writeFileSync(input, 'import {Page, Button} from "loom/canvas"; export default function App(){return <Page><Button>Offline</Button></Page>}')
    const cli = spawnSync(process.execPath, [join(root, 'scripts/loom-canvas/compile-canvas.mjs'), '--in', input, '--out', output], { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_PATH: '', ESBUILD_BINARY_PATH: '' }, timeout: 30000 })
    assert.equal(cli.status, 0, cli.stderr)
    assert.match(readFileSync(output, 'utf8'), /connect-src 'none'/)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
