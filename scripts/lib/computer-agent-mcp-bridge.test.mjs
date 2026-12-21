import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  Bridge,
  BridgeError,
  handle,
  readAuthority,
  readToken,
  validateEndpoint
} from './computer-agent-mcp-bridge.mjs'

const bridgePath = resolve(import.meta.dirname, 'computer-agent-mcp-bridge.mjs')
const VALID_TOKEN = 'a'.repeat(64)

test('authority guard admits pi/codex/dsh and refuses claude-code-cli or bad scope', () => {
  for (const runtime of ['pi', 'codex-cli', 'deepseek-harness']) {
    const auth = readAuthority({
      LOOM_COMPUTER_AGENT_RUNTIME: runtime,
      LOOM_COMPUTER_AGENT_SUBJECT: 'agent-1',
      LOOM_COMPUTER_AGENT_SCOPE: 'control'
    })
    assert.deepEqual(auth, { runtime, subject: 'agent-1', scope: 'control' })
  }
  assert.throws(
    () => readAuthority({
      LOOM_COMPUTER_AGENT_RUNTIME: 'claude-code-cli',
      LOOM_COMPUTER_AGENT_SUBJECT: 'agent-1',
      LOOM_COMPUTER_AGENT_SCOPE: 'view'
    }),
    err => err instanceof BridgeError && err.code === 'runtime_disabled' && err.fatal
  )
  assert.throws(
    () => readAuthority({
      LOOM_COMPUTER_AGENT_RUNTIME: 'pi',
      LOOM_COMPUTER_AGENT_SUBJECT: 'agent-1',
      LOOM_COMPUTER_AGENT_SCOPE: 'admin'
    }),
    err => err instanceof BridgeError && err.code === 'authority_unavailable' && err.fatal
  )
})

test('endpoint guard allows only exact loopback RPC path matching origin', () => {
  const ok = validateEndpoint('http://127.0.0.1:8767/api/v1/computer-agent/rpc', 'http://127.0.0.1:8767')
  assert.equal(ok.port, 8767)
  for (const [endpoint, origin] of [
    ['http://10.0.0.1:8767/api/v1/computer-agent/rpc', 'http://10.0.0.1:8767'],
    ['http://127.0.0.1:8767/api/v1/computer-agent/rpc?x=1', 'http://127.0.0.1:8767'],
    ['http://127.0.0.1:8768/api/v1/computer-agent/rpc', 'http://127.0.0.1:8767'],
    ['http://127.0.0.1:8767/api/v1/other', 'http://127.0.0.1:8767']
  ]) {
    assert.throws(() => validateEndpoint(endpoint, origin), err => err instanceof BridgeError && err.fatal)
  }
})

test('view scope narrows tools/list and refuses input locally before network', async () => {
  let calls = 0
  const bridge = new Bridge({
    endpoint: 'http://127.0.0.1:8767/api/v1/computer-agent/rpc',
    origin: 'http://127.0.0.1:8767',
    token: VALID_TOKEN,
    digest: 'sha256:abc',
    scope: 'view',
    transport: async () => { calls++; return { status: 200, body: '{"ok":true,"result":{}}' } }
  })
  const listed = await handle(bridge, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.deepEqual(listed.result.tools.map(t => t.name), ['screenshot'])
  const refused = await handle(bridge, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'mouse_click', arguments: { x: 10, y: 20, button: 'left', step: 'Click' } }
  })
  assert.equal(refused.result.isError, true)
  assert.equal(calls, 0, 'view scope must refuse input before touching the Host')
})

test('stdio child process works with minimal isolated env and completes real loopback RPC + fatal 401 exit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loom-node-bridge-'))
  const tokenFile = join(dir, 'grant-token')
  await writeFile(tokenFile, VALID_TOKEN, { mode: 0o600 })
  assert.equal(readToken(tokenFile), VALID_TOKEN)

  const seen = []
  let failAuth = false
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    seen.push({ auth: req.headers.authorization, origin: req.headers.origin, body })
    if (failAuth) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: { code: 'computer_agent_grant_revoked' } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    if (body.tool === 'screenshot') {
      res.end(JSON.stringify({
        ok: true,
        requestId: body.requestId,
        result: { pngBase64: 'iVBORw0KGgo=', width: 1280, height: 800, originX: 0, originY: 0, screenWidth: 1280, screenHeight: 800, scale: 1 }
      }))
      return
    }
    res.end(JSON.stringify({ ok: true, requestId: body.requestId, result: {} }))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const origin = `http://127.0.0.1:${port}`
  const endpoint = `${origin}/api/v1/computer-agent/rpc`

  try {
    // Deliberately mimic Pi managed-mcp `inheritEnv: false`: no PATH/HOME/LANG.
    const child = spawn(process.execPath, [bridgePath], {
      env: {
        LOOM_COMPUTER_AGENT_ENDPOINT: endpoint,
        LOOM_COMPUTER_AGENT_ORIGIN: origin,
        LOOM_COMPUTER_AGENT_TOKEN_FILE: tokenFile,
        LOOM_COMPUTER_AGENT_DIGEST: 'digest-v1',
        LOOM_COMPUTER_AGENT_RUNTIME: 'pi',
        LOOM_COMPUTER_AGENT_SUBJECT: 'pi-lead',
        LOOM_COMPUTER_AGENT_SCOPE: 'control'
      },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let outBuf = ''
    const waiters = []
    child.stdout.on('data', chunk => {
      outBuf += chunk.toString('utf8')
      let nl = outBuf.indexOf('\n')
      while (nl !== -1) {
        const line = outBuf.slice(0, nl)
        outBuf = outBuf.slice(nl + 1)
        const next = waiters.shift()
        if (next) next(JSON.parse(line))
        nl = outBuf.indexOf('\n')
      }
    })
    const send = msg => new Promise((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => rejectMsg(new Error('bridge response timeout')), 5000)
      waiters.push(val => { clearTimeout(timer); resolveMsg(val) })
      child.stdin.write(JSON.stringify(msg) + '\n')
    })

    const init = await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    assert.equal(init.result.serverInfo.name, 'loom-computer-agent')

    const tools = await send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    assert.deepEqual(tools.result.tools.map(t => t.name), ['screenshot', 'mouse_click', 'wheel', 'key', 'text'])

    const shot = await send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'screenshot', arguments: {} } })
    assert.equal(shot.result.isError, false)
    assert.equal(shot.result.content[0].type, 'image')
    assert.equal(shot.result.content[0].mimeType, 'image/png')
    assert.equal(seen[0].auth, `Bearer ${VALID_TOKEN}`)
    assert.equal(seen[0].origin, origin)
    assert.equal(seen[0].body.expectedConfigDigest, 'digest-v1')

    const click = await send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'mouse_click', arguments: { x: 100, y: 200, button: 'left', step: 'Click browser bar' } }
    })
    assert.equal(click.result.isError, false)
    assert.notEqual(seen[0].body.requestId, seen[1].body.requestId)

    failAuth = true
    const revoked = await send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'screenshot', arguments: {} } })
    assert.equal(revoked.result.isError, true)
    const exitCode = await new Promise(r => child.once('exit', r))
    assert.equal(exitCode, 1)
  } finally {
    await new Promise(r => server.close(r))
    await rm(dir, { recursive: true, force: true })
  }
})
