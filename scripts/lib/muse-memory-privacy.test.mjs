import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { launchHost, within } from './host-test-client.mjs'
import { coreDataDirectoryArguments } from './runtime-camp-files-root.mjs'

const clear = 'memory.muse.clear_log'
const config = 'memory.muse.embedding_config'
const log = 'memory.muse.log'

test('only trusted local and Web Owner management can clear Muse history; external MCP and a signed-in member cannot',
  { timeout: 120_000, skip: process.platform === 'linux' ? false : 'requires the Linux Host acceptance job' }, async () => {
    // On Linux a missing binary fails; no source scan stands in for the real RPC listener.
    const hostBinary = await realpath(process.env.LOOM_HOST_BIN ?? resolve(import.meta.dirname, '../../target/debug/loom-host'))
    const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-muse-rpc-')))
    let host
    try {
      const home = join(root, 'home'), data = join(root, 'core'), ui = join(root, 'ui')
      await Promise.all([home, data, ui].map(dir => mkdir(dir, { mode: 0o700 })))
      await writeFile(join(ui, 'index.html'), '<!doctype html><title>Fixture</title>\n')
      host = launchHost(hostBinary, [...coreDataDirectoryArguments(data, { homeDirectory: home }),
        '--skill-library-root', join(data, 'skills'), '--mcp-config-path', join(data, 'mcp.json')], {
        cwd: root, env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: root, LOOM_DEPLOYMENT_MODE: 'personal' }
      })
      await within(host.ready)
      const web = await host.request('host.web.start', { listen: '127.0.0.1:0', uiDirectory: ui })
      const origin = new URL(web.origin)
      assert.equal(origin.protocol, 'http:')
      assert.equal(origin.hostname, '127.0.0.1')
      async function request(path, body, bearer, want = 200, method = 'POST') {
        const response = await fetch(new URL(path, origin), {
          method, redirect: 'error', signal: AbortSignal.timeout(15_000),
          headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: 'Bearer ' + bearer } : {}) },
          body: JSON.stringify(body)
        })
        assert.equal(response.status, want, path + ' status')
        return response.json()
      }
      const owner = await request('/api/v1/login', { administratorToken: web.administratorToken, protocolVersion: 6 })
      assert.equal(owner.cloudUser.role, 'owner')
      const management = (bearer, operation, params = {}, want = 200) =>
        request('/api/v1/request', { operation, params }, bearer, want)
      const manage = async (operation, params) => {
        const reply = await management(owner.token, operation, params)
        assert.equal(reply.error, null)
        return reply.result
      }

      await request('/api/v1/admin/settings', { allowMemberLogin: true }, owner.token, 200, 'PATCH')
      const invite = await request('/api/v1/admin/invites', { note: 'Muse fixture', ttlSecs: 600 }, owner.token, 201)
      const redemption = await request('/api/v1/auth/invite/redeem', {
        token: invite.token, displayName: 'Muse Fixture Member', identifier: 'muse-fixture-member',
        password: randomBytes(24).toString('base64url')
      })
      const member = await request('/api/v1/login-ticket', { protocolVersion: 6, ticket: redemption.ticket })
      assert.equal(member.cloudUser.role, 'member')
      assert.notEqual(member.cloudUser.id, owner.cloudUser.id)
      assert.equal((await manage(config)).allowUnmatched, false)

      const { token: external } = await request('/api/mcp/tokens', { name: 'Disposable fixture client' }, owner.token)
      assert.equal(typeof external, 'string')
      let id = 0
      const mcp = (method, params) => request('/api/mcp', { jsonrpc: '2.0', id: ++id, method, params }, external)
      const call = (name, args) => mcp('tools/call', { name, arguments: args })
      const allowed = async (name, args) => {
        const reply = await call(name, args)
        assert.equal(reply.error, undefined)
        assert.notEqual(reply.result.isError, true)
        return JSON.parse(reply.result.content[0].text)
      }
      const tools = (await mcp('tools/list', {})).result.tools.map(tool => tool.name)
      for (const legacy of ['memory_remember', 'memory_forget', 'memory_recall', 'memory_undo']) {
        assert.ok(tools.includes(legacy), legacy)
      }
      const putThenForget = async text => {
        const item = await allowed('memory_remember', { text })
        const forgotten = await allowed('memory_forget', { id: item.id })
        assert.equal(typeof forgotten.changeId, 'string')
        return forgotten.changeId
      }
      const changeId = await putThenForget('Synthetic river sketch')
      const preview = await manage(log)
      assert.equal(preview[0].id, changeId)
      const expected = { expectedLatestChangeId: preview[0].id }
      await management(undefined, clear, expected, 401)
      for (const [operation, params] of [[log, {}], [clear, expected], [config, {}], [config, { allowUnmatched: false }]]) {
        const denied = await management(member.token, operation, params, 403)
        assert.ok(['owner_only', 'owner_required'].includes(denied.error.code))
        assert.equal(denied.result, undefined)
      }
      for (const [name, args] of [[clear, expected], ['memory_clear_log', expected],
        [config, {}], ['memory_embedding_config', {}]]) {
        assert.ok(!tools.includes(name))
        const denied = await call(name, args)
        assert.equal(denied.error?.code, -32602)
        assert.equal(denied.result, undefined)
      }
      assert.equal((await manage(log))[0].id, changeId, 'denied calls must not mutate the live fixture')
      assert.deepEqual(await manage(clear, expected), { cleared: 1 })
      assert.deepEqual(await manage(log), [])

      const localId = await putThenForget('Synthetic bridge sketch')
      const localPreview = await host.request(log)
      assert.equal(localPreview[0].id, localId)
      assert.deepEqual(await host.request(clear, { expectedLatestChangeId: localPreview[0].id }), { cleared: 1 })
      assert.deepEqual(await manage(log), [])
    } finally {
      try { await host?.close() } finally { await rm(root, { recursive: true, force: true }) }
    }
  })
