import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import esbuild from 'esbuild'

const root = resolve(import.meta.dirname, '..')
const outputRoot = resolve(process.env.FIRST_RUN_SHOTS_DIR ?? join(root, 'out', 'first-run-react-mock'))
const work = await mkdtemp(join(tmpdir(), 'loom-first-run-react-mock-'))
await mkdir(outputRoot, { recursive: true })
await esbuild.build({
  entryPoints: [join(root, 'scripts/fixtures/first-run-react-mock.tsx')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  outfile: join(work, 'fixture.js'),
  loader: { '.png': 'file', '.svg': 'file', '.webp': 'file', '.ico': 'file' },
  alias: { '@contracts': join(root, 'packages/contracts/src/index.ts') },
  logLevel: 'silent'
})
await writeFile(join(work, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>')
const server = createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname
  const file = path === '/' ? 'index.html' : path.slice(1)
  try {
    const body = await readFile(join(work, file))
    res.setHeader('content-type', file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : file.endsWith('.png') ? 'image/png' : file.endsWith('.svg') ? 'image/svg+xml' : 'text/html')
    res.end(body)
  } catch { res.statusCode = 404; res.end('missing') }
})
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
const port = server.address().port
const chrome = process.env.CHROME_BIN ?? '/home/ubuntu/.local/bin/google-chrome'
const shots = []
for (const step of ['welcome', 'connect', 'assistant', 'message']) {
  for (const theme of ['day', 'night']) {
    const output = join(outputRoot, `after-${step}-${theme}-1040x700.png`)
    const args = ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--window-size=1040,700', '--virtual-time-budget=3000', `--screenshot=${output}`, `http://127.0.0.1:${port}/?step=${step}&theme=${theme}`]
    await new Promise((resolveRun, rejectRun) => {
      const child = spawn(chrome, args, { stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', chunk => { stderr += chunk })
      child.once('exit', code => code === 0 ? resolveRun() : rejectRun(new Error(`Chrome exited ${code}: ${stderr.slice(-500)}`)))
      child.once('error', rejectRun)
    })
    shots.push(output)
  }
}
server.close()
console.log(JSON.stringify({ outputRoot, shots }, null, 2))
