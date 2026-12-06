#!/usr/bin/env node
// Isolated acceptance for the managed Pi upgrade path of a previous LOOM cloud
// data root: copy a stopped LOOM data root, start exactly the candidate Server
// against that copy, then prove the seeded Pi 主助手 answers one real Web/API
// message without any manual chmod, runtime rescan, or model/provider edit. The
// input data is never mutated. A pre-rename data root is refused by the missing
// `loom.sqlite` marker; nothing is migrated or renamed into place.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

const args = process.argv.slice(2), options = {}
for (let index = 0; index < args.length; index += 2) {
  assert.ok(['--server', '--old-data-tar', '--embedded-pi-root', '--output'].includes(args[index]) && args[index + 1], `bad arguments: ${args.join(' ')}`)
  assert.equal(options[args[index]], undefined, `duplicate ${args[index]}`)
  options[args[index]] = resolve(args[index + 1])
}
for (const key of ['--server', '--old-data-tar', '--embedded-pi-root', '--output']) assert.ok(options[key], `missing ${key}`)
for (const key of ['--server', '--old-data-tar', '--embedded-pi-root']) assert.ok(isAbsolute(options[key]), `${key} must be absolute`)
assert.equal(process.platform, 'linux', 'this copy/upgrade acceptance currently targets the Linux cloud server boundary')
assert.ok(existsSync(options['--server']), `missing Server: ${options['--server']}`)
assert.ok(existsSync(options['--old-data-tar']), `missing old data tar: ${options['--old-data-tar']}`)
assert.ok(existsSync(join(options['--embedded-pi-root'], 'pi-bundle.json')), 'embedded Pi root must contain pi-bundle.json')

await mkdir(options['--output'], { recursive: true, mode: 0o700 })
const output = await realpath(options['--output'])
const fixture = await realpath(await mkdtemp(join(tmpdir(), 'loom-seeded-pi-upgrade-')))
const extracted = join(fixture, 'old-data')
await mkdir(extracted, { mode: 0o700 })
execFileSync('tar', ['-xzf', options['--old-data-tar'], '-C', extracted], { stdio: ['ignore', 'pipe', 'pipe'] })
const dataDir = existsSync(join(extracted, 'loom.sqlite')) ? extracted : join(extracted, 'data')
assert.ok(existsSync(join(dataDir, 'loom.sqlite')), `extracted old data has no loom.sqlite at ${dataDir}`)
assert.ok(existsSync(join(dataDir, 'web-auth.json')), 'extracted old data has no web-auth.json; refusing to invent or print credentials')
const auth = JSON.parse(await readFile(join(dataDir, 'web-auth.json'), 'utf8'))
const administratorToken = String(auth.administratorToken ?? auth.administrator_token ?? '')
assert.match(administratorToken, /^[0-9a-f]{64}$/i, 'old web-auth.json does not contain the expected owner token shape')

const port = 43100 + Math.floor(Math.random() * 1800)
const origin = `http://127.0.0.1:${port}`
const marker = `UPGRADED_PI_OK_${randomUUID().slice(0, 8)}`
const evidence = {
  schema: 'cloud-seeded-pi-upgrade/1', verdict: 'FAIL', marker,
  inputs: {
    serverSha256: createHash('sha256').update(await readFile(options['--server'])).digest('hex'),
    oldDataTarSha256: createHash('sha256').update(await readFile(options['--old-data-tar'])).digest('hex'),
    embeddedPiRoot: options['--embedded-pi-root'],
    embeddedPiManifestSha256: createHash('sha256').update(await readFile(join(options['--embedded-pi-root'], 'pi-bundle.json'))).digest('hex')
  },
  isolation: { fixture, dataDir, output, inputDataMutated: false },
  forbiddenManualSteps: { chmod: false, runtimeRescan: false, providerOrModelEdit: false },
  stages: []
}
const stage = (name, detail = {}) => evidence.stages.push({ name, at: new Date().toISOString(), detail })
const clip = (value, limit = 500) => String(value ?? '').length > limit ? `${String(value ?? '').slice(0, limit)}…` : String(value ?? '')
const sleep = ms => new Promise(done => setTimeout(done, ms))
let server = null, serverOutput = ''
async function stopServer() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return
  server.kill('SIGTERM')
  const closed = await Promise.race([
    new Promise(done => server.once('close', done)),
    sleep(12000).then(() => null)
  ])
  if (closed === null) server.kill('SIGKILL')
}
function startServer() {
  const env = {
    ...process.env,
    LOOM_EMBEDDED_PI_ROOT: options['--embedded-pi-root'],
    PI_CODING_AGENT_DIR: join(dataDir, 'runtime-home', 'pi')
  }
  server = spawn(options['--server'], ['--data-dir', dataDir, '--listen', `127.0.0.1:${port}`, '--public-origin', origin], {
    env, stdio: ['ignore', 'pipe', 'pipe']
  })
  server.stdout.on('data', chunk => { serverOutput = (serverOutput + chunk).slice(-12000) })
  server.stderr.on('data', chunk => { serverOutput = (serverOutput + chunk).slice(-12000) })
}
async function waitReady() {
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    if (server.exitCode !== null || server.signalCode !== null) throw new Error(`candidate Server exited before readiness: ${clip(serverOutput, 1000)}`)
    try {
      const response = await fetch(origin + '/', { redirect: 'error', signal: AbortSignal.timeout(1500) })
      if (response.status === 200) return
    } catch {}
    await sleep(250)
  }
  throw new Error(`candidate Server readiness timeout: ${clip(serverOutput, 1000)}`)
}
let bearer = ''
async function http(path, body, timeoutMs = 30000) {
  const response = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok) throw new Error(`${path} HTTP ${response.status}: ${clip(JSON.stringify(payload))}`)
  return payload
}
async function core(operation, params, timeoutMs = 30000) {
  const reply = await http('/api/v1/request', { operation, params }, timeoutMs)
  if (reply?.error) throw new Error(`${operation}: ${clip(reply.error.code)} ${clip(reply.error.message)}`)
  return reply?.result
}
try {
  stage('isolated-copy', { dataDirKind: dataDir === extracted ? 'tar-root' : 'data-child' })
  startServer()
  await waitReady()
  stage('server-ready', { origin })
  const login = await http('/api/v1/login', { protocolVersion: 6, administratorToken })
  bearer = String(login?.token ?? '')
  assert.match(bearer, /^[0-9a-f]{64}$/i, 'login returned no bearer token')
  stage('login', { protocolVersion: login.protocolVersion ?? null })

  // Runtime discovery is intentionally asynchronous after the first ready frame.
  // Wait only for its normal automatic result; this is not a manual rescan.
  const discoveryDeadline = Date.now() + 30000
  let piInstallation = null
  while (Date.now() < discoveryDeadline) {
    const installations = await core('runtime.installations.list')
    piInstallation = (Array.isArray(installations) ? installations : []).find(row =>
      String(row?.adapterKind ?? row?.adapter_kind ?? '') === 'pi' || String(row?.commandName ?? row?.command_name ?? '') === 'pi'
    )
    if (piInstallation && String(piInstallation.pathState ?? piInstallation.path_state ?? '') === 'valid') break
    await sleep(500)
  }
  assert.equal(String(piInstallation?.pathState ?? piInstallation?.path_state ?? ''), 'valid', `managed Pi discovery did not finish: ${clip(JSON.stringify(piInstallation))}`)
  stage('runtime-discovery', {
    executablePath: piInstallation.executablePath ?? piInstallation.executable_path ?? null,
    generation: piInstallation.generation ?? null,
    pathState: piInstallation.pathState ?? piInstallation.path_state ?? null
  })

  const members = await core('members.list')
  const pi = (Array.isArray(members) ? members : []).find(row =>
    String(row?.slug ?? '') === 'loom-builtin-pi-primary' || String(row?.displayName ?? row?.name ?? '').includes('Pi')
  )
  assert.ok(pi, 'seeded Pi 主助手 not found after upgrade')
  const agentId = String(pi.agentId ?? pi.id)
  assert.ok(agentId, 'seeded Pi member has no agent id')
  stage('seeded-member', { agentId, slug: pi.slug ?? null, displayName: pi.displayName ?? pi.name ?? null })

  const created = await core('threads.create', {
    commandId: randomUUID(), name: `升级后 Pi 主助手复验 ${marker.slice(-8)}`, workspace: null,
    memberAgentIds: [agentId], defaultLeadAgentId: agentId, collaborationMode: 'peer'
  }, 45000)
  const threadId = String(created?.payload?.threadId ?? created?.payload?.campId ?? '')
  assert.ok(threadId, `threads.create returned no thread id: ${clip(JSON.stringify(created))}`)
  stage('thread-create', { status: created.status ?? null, threadId })

  const prompt = `请只回复 ${marker}，不要调用任何工具，不要添加其他文字。`
  const sent = await core('thread.messages.send', {
    commandId: randomUUID(), threadId,
    content: { version: 2, segments: [{ kind: 'text', text: prompt }] },
    sourceAttachments: [], quotes: [], replyToThreadMessageId: null,
    execution: { taskId: null, purpose: 'cloud seeded Pi upgrade verification', completionRole: 'required' }
  }, 60000)
  stage('message-send', { status: sent?.commandResult?.status ?? null })

  const deadline = Date.now() + 180000
  let last = null
  while (Date.now() < deadline) {
    last = await core('camps.open', { threadId, traceId: randomUUID() }, 45000)
    const messages = Array.isArray(last?.messages) ? last.messages : []
    const hit = messages.find(message => String(message?.authorType ?? '') === 'agent' && String(message?.body ?? message?.text ?? '').includes(marker))
    if (hit) {
      evidence.verdict = 'PASS'
      evidence.reply = { id: hit.id ?? null, authorId: hit.authorId ?? null, body: clip(hit.body ?? hit.text ?? '', 300) }
      break
    }
    const failed = (Array.isArray(last?.agentRuns) ? last.agentRuns : []).find(run => ['failed', 'error', 'cancelled'].includes(String(run?.status ?? '')))
    if (failed) {
      evidence.failureRun = { id: failed.id ?? null, status: failed.status ?? null, waitReason: failed.waitReason ?? null, terminalReasonCode: failed.terminalReasonCode ?? null }
      break
    }
    await sleep(2500)
  }
  if (evidence.verdict !== 'PASS' && !evidence.failureRun) {
    const messages = Array.isArray(last?.messages) ? last.messages : []
    const runs = Array.isArray(last?.agentRuns) ? last.agentRuns : []
    evidence.lastSnapshot = {
      messageCount: messages.length,
      messages: messages.slice(-4).map(message => ({ id: message.id ?? null, authorType: message.authorType ?? null, authorId: message.authorId ?? null, body: clip(message.body ?? message.text ?? '', 180) })),
      runs: runs.slice(-4).map(run => ({ id: run.id ?? null, status: run.status ?? null, waitReason: run.waitReason ?? null, terminalReasonCode: run.terminalReasonCode ?? null }))
    }
  }
  stage('verdict', { verdict: evidence.verdict })
} catch (error) {
  evidence.error = clip(error?.stack || error?.message || String(error), 1200)
} finally {
  await stopServer().catch(error => { evidence.stopError = clip(error?.message || error, 240) })
  const reportPath = join(output, 'cloud-seeded-pi-upgrade-report.json')
  evidence.reportPath = reportPath
  const canonical = JSON.stringify({ ...evidence, evidenceSha256: undefined, reportSha256: undefined }, null, 2)
  evidence.evidenceSha256 = createHash('sha256').update(canonical).digest('hex')
  await writeFile(reportPath, JSON.stringify(evidence, null, 2) + '\n', { mode: 0o600 })
  evidence.reportSha256 = createHash('sha256').update(await readFile(reportPath)).digest('hex')
  console.log(JSON.stringify({ verdict: evidence.verdict, reportPath, reportSha256: evidence.reportSha256, marker, error: evidence.error ?? null }, null, 2))
  process.exitCode = evidence.verdict === 'PASS' ? 0 : 1
}

