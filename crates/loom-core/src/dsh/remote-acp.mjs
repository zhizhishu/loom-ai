// Controlled DSH ACP entry. The verified B installation supplies both module paths.
// Native ACP owns parsing, methods, session lifetime and cancellation; this file only
// decorates its runtime Stream at the existing config.stream seam.
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, renameSync, writeFileSync, readdirSync, unlinkSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Readable, Writable } from 'node:stream'

export const name = 'loom-remote-acp'
export const inject = ['agents', 'llm', 'sessionPersistence', 'sessions', 'loader', 'rovaiDshReady']
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const requireFact = (condition, code) => { if (!condition) throw new Error(code) }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function readJson(file, limit = 2 * 1024 * 1024) {
  const stat = lstatSync(file)
  requireFact(stat.isFile() && !stat.isSymbolicLink() && stat.size <= limit, 'dsh_remote_material_invalid')
  return JSON.parse(readFileSync(file, 'utf8'))
}
function scope(config) {
  return { schemaVersion: 1, agentRunId: config.agentRunId, executionEpoch: config.executionEpoch,
    nativeBindingId: config.nativeBindingId, nativeBindingGeneration: config.nativeBindingGeneration,
    bootstrapPayloadDigest: config.bootstrapPayloadDigest }
}
function validateConfig(config) {
  requireFact(config.schemaVersion === 1 && config.adapterKind === 'deepseek-harness'
    && typeof config.agentRunId === 'string' && config.agentRunId.length > 0
    && Number.isSafeInteger(config.executionEpoch) && config.executionEpoch > 0
    && typeof config.nativeBindingId === 'string' && config.nativeBindingId.length > 0
    && Number.isSafeInteger(config.nativeBindingGeneration) && config.nativeBindingGeneration > 0
    && (config.expectedNativeSessionId === null || typeof config.expectedNativeSessionId === 'string')
    && typeof config.bootstrap === 'string' && config.bootstrap.trim()
    && hash(config.bootstrap) === config.bootstrapPayloadDigest && config.localHook === null,
  'dsh_remote_config_invalid')
  for (const key of ['workspaceRoot', 'bindingRoot', 'observationRoot', 'modelResultPath']) {
    requireFact(typeof config[key] === 'string' && isAbsolute(config[key]), 'dsh_remote_path_invalid')
  }
}

async function modelReadiness(config) {
  const deadline = Date.now() + 25000
  for (;;) {
    try {
      const result = readJson(config.modelResultPath)
      requireFact(result.schemaVersion === 1 && ['ready', 'native_only'].includes(result.status), 'dsh_remote_model_preparation_failed')
      for (const input of result.inputs ?? []) {
        let digest
        try { digest = hash(readFileSync(input.path)) } catch (error) {
          if (error.code !== 'ENOENT') throw new Error('dsh_remote_model_input_unreadable')
          digest = null
        }
        requireFact(digest === input.digest, 'dsh_remote_model_input_changed')
      }
      // Do not send native input paths, provider configuration or diagnostic text to A.
      return { schemaVersion: 1, status: result.status, modelDigest: result.modelDigest ?? null,
        webProviders: result.webProviders ?? [], rejectedProviders: result.rejectedProviders ?? [],
        diagnostics: (result.diagnostics ?? []).map(row => ({ code: row.code })) }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      requireFact(Date.now() < deadline, 'dsh_remote_model_readiness_timeout')
      await sleep(25)
    }
  }
}

function bindSession(ctx, config, sessionId) {
  requireFact(typeof sessionId === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(sessionId), 'dsh_remote_session_invalid')
  requireFact(config.expectedNativeSessionId === null || config.expectedNativeSessionId === sessionId, 'dsh_remote_resume_identity_mismatch')
  const session = ctx.sessions.get(sessionId)
  requireFact(session?.id === sessionId && session.header.parentSession == null
    && realpathSync(session.header.cwd) === realpathSync(config.workspaceRoot), 'dsh_remote_session_scope_mismatch')
  const value = { schemaVersion: 1, sessionId, bootstrap: config.bootstrap, sha256: config.bootstrapPayloadDigest }
  const file = join(config.bindingRoot, sessionId + '.json')
  try {
    const prior = readJson(file)
    requireFact(prior.schemaVersion === value.schemaVersion && prior.sessionId === sessionId
      && prior.bootstrap === value.bootstrap && prior.sha256 === value.sha256, 'dsh_remote_bootstrap_conflict')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    writeFileSync(file + '.tmp', JSON.stringify(value), { flag: 'wx', mode: 0o600 })
    renameSync(file + '.tmp', file)
  }
  return { ...scope(config), sessionId, cwd: session.header.cwd }
}

function decorateObservation(config, message) {
  const { sessionId, update } = message.params
  requireFact(typeof sessionId === 'string' && update && typeof update === 'object', 'dsh_remote_update_invalid')
  const meta = update._meta ??= {}
  if (update.sessionUpdate === 'tool_call_update' && ['completed', 'failed'].includes(update.status)) {
    requireFact(typeof update.toolCallId === 'string', 'dsh_remote_call_missing')
    const file = join(config.observationRoot, hash(JSON.stringify([sessionId, update.toolCallId])) + '.json')
    const row = readJson(file, 5 * 1024 * 1024)
    requireFact(row.schemaVersion === 1 && row.sessionId === sessionId && row.callId === update.toolCallId
      && typeof row.isError === 'boolean', 'dsh_remote_observation_mismatch')
    meta.loomDshObservation = row
    unlinkSync(file)
  }
  if (update.sessionUpdate === 'usage_update') {
    const prefix = hash(sessionId) + '.usage-'
    const files = readdirSync(config.observationRoot).filter(file => file.startsWith(prefix) && file.endsWith('.json'))
    requireFact(files.length <= 1024, 'dsh_remote_usage_budget')
    meta.dshUsage = files.map(file => {
      const row = readJson(join(config.observationRoot, file), 16384)
      requireFact(row.schemaVersion === 1 && row.sessionId === sessionId && Number.isSafeInteger(row.seq)
        && row.seq >= 0 && Number.isSafeInteger(row.turn) && row.turn >= 0, 'dsh_remote_usage_mismatch')
      return row
    }).sort((a, b) => a.seq - b.seq)
    for (const file of files) unlinkSync(join(config.observationRoot, file))
  }
  meta.loomDsh = { ...scope(config), sessionId }
}

export function createRemoteAcpStream(ctx, config, nativeStream) {
  validateConfig(config)
  requireFact(nativeStream?.readable?.getReader && nativeStream?.writable?.getWriter, 'dsh_remote_stream_unsupported')
  const pending = new Map()
  let rootSessionId = null
  let initialized = false
  const input = nativeStream.readable.pipeThrough(new TransformStream({
    transform(message, controller) {
      if (['session/new', 'session/resume'].includes(message.method)) {
        requireFact(initialized, 'dsh_remote_initialize_required')
        requireFact(rootSessionId === null, 'dsh_remote_second_root_session')
        requireFact(realpathSync(message.params?.cwd) === realpathSync(config.workspaceRoot), 'dsh_remote_request_workspace_mismatch')
        requireFact((message.params?.mcpServers?.length ?? 0) === 0, 'dsh_remote_session_mcp_unsupported')
        requireFact(config.expectedNativeSessionId === null || (message.method === 'session/resume'
          && message.params?.sessionId === config.expectedNativeSessionId), 'dsh_remote_exact_resume_required')
      }
      if (message.id !== undefined && ['initialize', 'session/new', 'session/resume'].includes(message.method)) {
        requireFact(!pending.has(message.id) && pending.size < 64, 'dsh_remote_request_conflict')
        pending.set(message.id, { method: message.method, params: message.params })
      }
      controller.enqueue(message)
    }
  }))
  const writer = nativeStream.writable.getWriter()
  return {
    readable: input,
    writable: new WritableStream({
      async write(message) {
        const request = pending.get(message.id)
        if (request) {
          pending.delete(message.id)
          if (message.result) {
            if (request.method === 'initialize') {
              // Readiness is injected before this entry starts; model publication is
              // after Loader completion, so wait here, not in the plugin lifecycle.
              requireFact(ctx.rovaiDshReady?.ready === true, 'dsh_remote_mcp_not_ready')
              const prepared = await modelReadiness(config)
              message.result._meta = { ...message.result._meta, loomDsh: { ...scope(config),
                readiness: { mcp: true, hooks: 'not_requested' }, modelPreparation: prepared } }
              initialized = true
            } else {
              const id = request.method === 'session/new' ? message.result.sessionId : request.params?.sessionId
              requireFact(rootSessionId === null || rootSessionId === id, 'dsh_remote_second_root_session')
              const receipt = bindSession(ctx, config, id)
              rootSessionId = id
              message.result._meta = { ...message.result._meta, loomDsh: receipt }
            }
          }
        }
        if (message.method === 'session/update') {
          // Native config-option updates can precede the new/resume response. They
          // are metadata, not tool facts, and must not bind a root ahead of success.
          const update = message.params?.update
          if (['tool_call', 'tool_call_update', 'usage_update'].includes(update?.sessionUpdate)) {
            requireFact(rootSessionId !== null && message.params.sessionId === rootSessionId, 'dsh_remote_update_scope_mismatch')
            decorateObservation(config, message)
          }
        }
        await writer.write(message)
      },
      close: () => writer.close(),
      abort: reason => writer.abort(reason)
    })
  }
}

export async function apply(ctx, config) {
  for (const key of ['officialModulePath', 'sdkModulePath']) {
    requireFact(typeof config[key] === 'string' && isAbsolute(config[key]), 'dsh_remote_module_path_required')
    const stat = lstatSync(config[key])
    requireFact(stat.isFile() && !stat.isSymbolicLink(), 'dsh_remote_module_invalid')
  }
  // Paths are supplied only by Node's verified installation admission, never
  // guessed from PATH, cwd or an inherited environment variable.
  const official = await import(pathToFileURL(config.officialModulePath).href)
  const sdk = await import(pathToFileURL(config.sdkModulePath).href)
  requireFact(typeof official.apply === 'function' && typeof sdk.ndJsonStream === 'function'
    && Array.isArray(official.inject) && official.inject.every(service => inject.includes(service)), 'dsh_remote_official_api_unsupported')
  requireFact(config.nativeConfigEntryId === 'acp', 'dsh_remote_native_entry_id_invalid')
  const entries = [...ctx.loader.entries()].filter(entry => entry.options.id === config.nativeConfigEntryId)
  requireFact(entries.length === 1 && entries[0].disabled === true
    && entries[0].options.name === '@deepseek-ai/dsh-acp' && entries[0].ctx,
  'dsh_remote_native_entry_invalid')
  const entry = entries[0]
  // Match Loader's source-context interpolation followed by the official schema,
  // without activating the disabled entry or committing config back to its tree.
  const { interpolate } = await ctx.loader.import('@deepseek-ai/cordis-plugin-loader')
  const { resolveConfig } = await ctx.loader.import('@deepseek-ai/cordis')
  requireFact(typeof interpolate === 'function' && typeof resolveConfig === 'function'
    && official.Config, 'dsh_remote_native_config_api_unsupported')
  let nativeConfig
  try {
    nativeConfig = resolveConfig({ Config: official.Config }, interpolate(entry.ctx, entry.options.config ?? {}))
    requireFact(nativeConfig && typeof nativeConfig === 'object' && !Array.isArray(nativeConfig)
      && !Object.hasOwn(nativeConfig, 'stream'), 'dsh_remote_native_config_invalid')
  } catch {
    throw new Error('dsh_remote_native_config_invalid')
  }
  const nativeStream = sdk.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
  return official.apply(ctx, { ...nativeConfig,
    stream: createRemoteAcpStream(ctx, config, nativeStream) })
}
