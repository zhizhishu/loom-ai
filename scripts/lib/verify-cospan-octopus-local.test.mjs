import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { runProtocolChecks, resolveLiveOrigin, verifyResponse, formatResultLine, REASONS } from '../verify-cospan-octopus-local.mjs'

const key = 'sk-dummy-test-not-real-0123456789abcdef'
const poison = 'ambient-poison-must-never-be-read'
const cli = fileURLToPath(new URL('../verify-cospan-octopus-local.mjs', import.meta.url))
function invoke(args) {
  const env = { OCT_API_KEY: poison }
  for (const name of ['SystemRoot', 'PATH', 'COMSPEC', 'TEMP', 'TMP', 'PATHEXT', 'WINDIR']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  const r = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 20000 })
  assert.ifError(r.error)
  const text = r.stdout + r.stderr
  assert.ok(!text.includes(key) && !text.includes(poison))
  return { code: r.status, text }
}
for (const [reason, args] of [
  ['confirmation_required', []], ['env_file_required', ['--live']],
  ['env_file_missing', ['--live', '--', '--env-file', join(tmpdir(), randomUUID())]],
  ['env_file_without_live', ['--self-test', '--', '--env-file', 'unused']]
]) test(`refuses ${reason}`, () => {
  const { code, text } = invoke(args)
  assert.equal(code, 2); assert.ok(text.includes(`reason=${reason}`))
})
test('direct and CLI origin policy rejects before dialing', async () => {
  let calls = 0
  const fetchImpl = () => { calls++; throw Error('unexpected dial') }
  for (const origin of ['http://oct.agent-ai.vip', 'https://example.invalid', 'https://oct.agent-ai.vip:444', 'https://user@oct.agent-ai.vip', 'https://oct.agent-ai.vip/?bad=1', 'https://oct.agent-ai.vip/#fragment', 'https://oct.agent-ai.vip/path']) {
    assert.throws(() => resolveLiveOrigin(origin))
    await assert.rejects(runProtocolChecks({ origin, apiKey: key, fetchImpl }))
  }
  await assert.rejects(runProtocolChecks({ originMode: 'other', apiKey: key, fetchImpl }))
  assert.equal(calls, 0)
})
test('owned loopback redirects and echoed secrets never reach result lines', async () => {
  const paths = []
  const server = createServer((req, res) => {
    paths.push(req.url)
    res.setHeader('x-test-echo', key)
    if (req.url === '/v1/chat/completions') { res.writeHead(302, { location: '/never' }); res.end(); return }
    if (req.url === '/v1/responses') { res.writeHead(400); res.end(key); return }
    res.end(JSON.stringify(req.url === '/v1/messages' ? { type: 'message', content: [{}], model: key } : { data: [{ id: key }] }))
  })
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok) })
  try {
    const rows = await runProtocolChecks({ originMode: 'loopback', origin: `http://127.0.0.1:${server.address().port}`, apiKey: key })
    assert.deepEqual(rows.map(r => r.reason), ['redirect', 'status', 'model_mismatch', 'model_missing'])
    assert.deepEqual(paths, ['/v1/chat/completions','/v1/responses','/v1/messages','/v1/models'])
    for (const r of rows) { assert.equal(r.ok, false); assert.ok(REASONS.includes(r.reason)); assert.ok(!formatResultLine(r).includes(key)) }
  } finally { server.closeAllConnections(); await new Promise(ok => server.close(ok)) }
})
test('wrong model does not pass any protocol', () => {
  for (const [p, body] of Object.entries({ chat: { choices: [{ text: 'x' }] }, responses: { output_text: 'x' }, messages: { type: 'message', content: [{}] } })) {
    assert.throws(() => verifyResponse(p, { model: 'other', ...body }), { code: 'model_mismatch' })
  }
  assert.throws(() => verifyResponse('models', { data: [] }), { code: 'model_missing' })
})
test('self-test labels its scope and verifies four synthetic endpoints', () => {
  const { code, text } = invoke(['--self-test']); assert.equal(code, 0)
  assert.match(text, /scope=http_protocol_only_not_native_cli/)
  assert.equal((text.match(/ok=true reason=ok verified_model=deepseek-v4\.1-flash/g) ?? []).length, 4)
  assert.match(text, /summary protocols=4 ok=4 failed=0/)
})
