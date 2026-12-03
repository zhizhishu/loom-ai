import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { apply, createRemoteAcpStream } from './remote-acp.mjs'

const digest = text => createHash('sha256').update(text).digest('hex')
async function fixture(action) {
  // Keep even test artifacts inside the authorized checkout.
  const root = mkdtempSync(resolve(import.meta.dirname, 'remote-acp-test-'))
  try {
    mkdirSync(join(root, 'bindings')); mkdirSync(join(root, 'observations'))
    const config = { schemaVersion: 1, adapterKind: 'deepseek-harness', agentRunId: 'run-1', executionEpoch: 1,
      nativeBindingId: 'binding-1', nativeBindingGeneration: 1, expectedNativeSessionId: null,
      bootstrap: 'frozen bootstrap', bootstrapPayloadDigest: digest('frozen bootstrap'), localHook: null,
      workspaceRoot: root, bindingRoot: join(root, 'bindings'), observationRoot: join(root, 'observations'), modelResultPath: join(root, 'models.json') }
    const session = { id: 'session-1', header: { cwd: root, parentSession: null } }
    const ctx = { rovaiDshReady: { ready: true }, sessions: { get: id => id === session.id ? session : undefined } }
    let input
    const output = []
    const native = { readable: new ReadableStream({ start(controller) { input = controller } }),
      writable: new WritableStream({ write(message) { output.push(structuredClone(message)) } }) }
    const stream = createRemoteAcpStream(ctx, config, native)
    const reader = stream.readable.getReader(), writer = stream.writable.getWriter()
    const request = async message => { const next = reader.read(); input.enqueue(message); assert.deepEqual((await next).value, message) }
    const initialize = async () => {
      writeFileSync(config.modelResultPath, JSON.stringify({ schemaVersion: 1, status: 'native_only' }))
      await request({ id: 0, method: 'initialize' })
      await writer.write({ id: 0, result: { protocolVersion: 1 } })
      output.length = 0
    }
    await action({ root, config, ctx, session, output, writer, request, initialize })
    await writer.close().catch(() => {}); await reader.cancel().catch(() => {})
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test('apply preserves disabled native entry config after context interpolation and official schema', () => fixture(async ({ root, config, ctx }) => {
  config.officialModulePath = join(root, 'official.mjs')
  config.sdkModulePath = join(root, 'sdk.mjs')
  config.nativeConfigEntryId = 'acp'
  writeFileSync(config.officialModulePath, `
    export const inject = ['agents', 'llm', 'sessionPersistence', 'sessions'];
    export const Config = { '~standard': { validate(value) {
      if (typeof value.provider !== 'string' || typeof value.model !== 'string') return { issues: [{}] };
      return { value: { provider: value.provider, model: value.model, sessionListPageSize: value.sessionListPageSize ?? 100 } };
    } } };
    export function apply(ctx, config) { ctx.applied = config; }
  `)
  writeFileSync(config.sdkModulePath, `
    export function ndJsonStream(_output, input) {
      // The pure fixture replaces stdio; release the supplied stdin adapter so
      // importing the real apply seam does not leave a live test handle.
      void input.cancel();
      return { readable: new ReadableStream(), writable: new WritableStream() };
    }
  `)
  const raw = { provider: { __jsExpr: 'selectedProvider' }, model: { __jsExpr: 'selectedModel' } }
  const nativeContext = { selectedProvider: 'native-provider', selectedModel: 'native-model' }
  const entry = { disabled: true, options: { id: 'acp', name: '@deepseek-ai/dsh-acp', config: raw }, ctx: nativeContext }
  let entries = [entry]
  let interpolated = false, validated = false
  ctx.loader = {
    entries: () => entries,
    async import(name) {
      if (name === '@deepseek-ai/cordis-plugin-loader') return {
        interpolate(context, value) {
          assert.equal(context, nativeContext)
          assert.equal(value, raw)
          interpolated = true
          return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, item?.__jsExpr ? context[item.__jsExpr] : item]))
        }
      }
      assert.equal(name, '@deepseek-ai/cordis')
      return { resolveConfig(runtime, value) {
        assert.equal(interpolated, true)
        validated = true
        const result = runtime.Config['~standard'].validate(value)
        if (result.issues) throw new Error('native secret must not escape')
        return result.value
      } }
    }
  }
  await apply(ctx, config)
  assert.equal(validated, true)
  assert.equal(ctx.applied.provider, 'native-provider')
  assert.equal(ctx.applied.model, 'native-model')
  assert.equal(ctx.applied.sessionListPageSize, 100)
  assert.ok(ctx.applied.stream.readable.getReader && ctx.applied.stream.writable.getWriter)
  assert.deepEqual(entry.options.config, raw)
  // No runtime model override is supplied: the original native provider/model
  // still reaches official apply, rather than an empty or forced default block.
  for (const invalid of [[], [entry, entry], [{ ...entry, disabled: false }],
    [{ ...entry, options: { ...entry.options, name: 'wrong-package' } }]]) {
    entries = invalid
    ctx.applied = null
    await assert.rejects(apply(ctx, config), /dsh_remote_native_entry_invalid/)
    assert.equal(ctx.applied, null)
  }
  entries = [entry]
  nativeContext.selectedModel = null
  await assert.rejects(apply(ctx, config), error => {
    assert.equal(error.message, 'dsh_remote_native_config_invalid')
    return true
  })
}))

test('initialize retains native response and returns only actual safe readiness', () => fixture(async ({ config, request, writer, output, root }) => {
  const input = join(root, 'native-input'); writeFileSync(input, 'native')
  writeFileSync(config.modelResultPath, JSON.stringify({ schemaVersion: 1, status: 'ready', modelDigest: 'digest', webProviders: [], rejectedProviders: [],
    inputs: [{ path: input, digest: digest('native') }], diagnostics: [{ code: 'native-only-code', secret: 'must-not-return' }] }))
  await request({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  await writer.write({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } })
  assert.equal(output[0].result.protocolVersion, 1)
  assert.deepEqual(output[0].result._meta.loomDsh.readiness, { mcp: true, hooks: 'not_requested' })
  assert.ok(!JSON.stringify(output).includes(input))
  assert.ok(!JSON.stringify(output).includes('must-not-return'))
}))

test('root binding exists before new response and tool observation is exact and one-shot', () => fixture(async ({ config, request, writer, output, initialize }) => {
  await initialize()
  await request({ id: 2, method: 'session/new', params: { cwd: config.workspaceRoot } })
  await writer.write({ id: 2, result: { sessionId: 'session-1' } })
  assert.equal(JSON.parse(readFileSync(join(config.bindingRoot, 'session-1.json'))).bootstrap, config.bootstrap)
  assert.equal(output[0].result._meta.loomDsh.sessionId, 'session-1')
  const row = { schemaVersion: 1, sessionId: 'session-1', callId: 'call-1', tool: 'bash', isError: false, exitCode: 7 }
  writeFileSync(join(config.observationRoot, digest(JSON.stringify(['session-1', 'call-1'])) + '.json'), JSON.stringify(row))
  const message = { method: 'session/update', params: { sessionId: 'session-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' } } }
  await writer.write(message)
  assert.deepEqual(output[1].params.update._meta.loomDshObservation, row)
  await assert.rejects(writer.write(message), /ENOENT/)
  assert.equal(output.length, 2)
}))

test('missing native readiness fails instead of publishing ready', () => fixture(async ({ ctx, request, writer, output }) => {
  ctx.rovaiDshReady = undefined
  await request({ id: 1, method: 'initialize' })
  await assert.rejects(writer.write({ id: 1, result: { protocolVersion: 1 } }), /dsh_remote_mcp_not_ready/)
  assert.equal(output.length, 0)

}))

test('exact resume never substitutes a different root session', () => fixture(async ({ config, request, writer, output, initialize }) => {
  await initialize()
  config.expectedNativeSessionId = 'session-other'
  await assert.rejects(request({ id: 3, method: 'session/resume', params: { sessionId: 'session-1', cwd: config.workspaceRoot } }), /dsh_remote_exact_resume_required/)
  assert.equal(output.length, 0)
}))

test('changed native model inputs are refused before initialize success', () => fixture(async ({ config, request, writer, output, root }) => {
  const input = join(root, 'native-input'); writeFileSync(input, 'changed')
  writeFileSync(config.modelResultPath, JSON.stringify({ schemaVersion: 1, status: 'ready', inputs: [{ path: input, digest: digest('old') }] }))
  await request({ id: 1, method: 'initialize' })
  await assert.rejects(writer.write({ id: 1, result: { protocolVersion: 1 } }), /dsh_remote_model_input_changed/)
  assert.equal(output.length, 0)
}))
