import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'

export const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

// Chromium announces its DevTools endpoint on stderr; the host can be a name,
// an IPv4 literal or a bracketed IPv6 literal.
const devToolsListening = /DevTools listening on ws:\/\/(\[[^\]]+\]|[^\s/:]+):(\d+)\//g
const devToolsActivePortName = 'DevToolsActivePort'
const remoteDebuggingPortSwitch = '--remote-debugging-port'
const probeIntervalMs = 100
// A launcher wrapper can exit while the browser it started keeps serving; give
// the endpoint channels a bounded moment before reporting the exit.
const exitGraceMs = 750

// Only this acceptance test harness allocates the probe port; closing it before
// Chrome binds accepts the tiny hand-off race.
async function allocateLoopbackPort() {
  const server = createServer()
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) throw Error('could not allocate a loopback DevTools port')
    return port
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
  }
}

// Chromium 158 on some CI hosts neither logs its endpoint nor writes
// DevToolsActivePort when asked for port 0. Rewrite only that exact request to
// an explicit loopback port owned by this harness; non-zero or malformed
// separate-form requests keep their original launch behavior.
async function rewriteZeroRemoteDebuggingPort(args = []) {
  const rewritten = [...args]
  for (let index = rewritten.length - 1; index >= 0; index--) {
    const argument = String(rewritten[index])
    if (argument === remoteDebuggingPortSwitch) {
      if (index + 1 >= rewritten.length || String(rewritten[index + 1]).trim() !== '0') return { args: rewritten, port: null }
      const port = await allocateLoopbackPort()
      // Chromium only parses the equals form, so normalize the separated request.
      rewritten.splice(index, 2, `${remoteDebuggingPortSwitch}=${port}`)
      return { args: rewritten, port }
    }
    if (argument.startsWith(`${remoteDebuggingPortSwitch}=`)) {
      if (argument.slice(remoteDebuggingPortSwitch.length + 1).trim() !== '0') return { args: rewritten, port: null }
      const port = await allocateLoopbackPort()
      rewritten[index] = `${remoteDebuggingPortSwitch}=${port}`
      return { args: rewritten, port }
    }
  }
  return { args: rewritten, port: null }
}

function userDataDirectory(args = []) {
  for (let index = 0; index < args.length; index++) {
    const argument = String(args[index])
    if (argument === '--user-data-dir') return args[index + 1] ? resolve(String(args[index + 1])) : null
    if (argument.startsWith('--user-data-dir=')) {
      const directory = argument.slice('--user-data-dir='.length)
      return directory ? resolve(directory) : null
    }
  }
  return null
}

function isLoopbackHost(host) {
  const normalized = String(host ?? '').trim().replace(/^\[|\]$/g, '').toLowerCase()
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1'
}

// Chromium writes this file once its endpoint listens. A profile reused across
// launches already holds the previous endpoint, so callers also compare the
// file it finds with the snapshot taken immediately before spawning. Content
// and the browser UUID line are part of that snapshot because a coarse mtime
// cannot distinguish a rewrite on the same port from the previous launch.
async function readActivePort(directory) {
  if (!directory) return null
  const path = join(directory, devToolsActivePortName)
  let text, details
  try {
    [text, details] = await Promise.all([readFile(path, 'utf8'), stat(path)])
  } catch {
    return null
  }
  const [portLine, uuidLine = ''] = text.split(/\r?\n/)
  const port = Number((portLine ?? '').trim())
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) return null
  return { path, port, uuid: uuidLine.trim() || null, content: text, modifiedMs: details.mtimeMs }
}

async function fetchJson(endpoint, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(timeoutMs, 5000)))
  try {
    const response = await fetch(endpoint, { signal: controller.signal })
    if (!response.ok) throw Error(`HTTP ${response.status}`)
    return await response.json()
  } catch (error) {
    const reason = error?.cause?.code ?? error?.code ?? error?.cause?.message ?? error?.message ?? String(error)
    throw Error(`${endpoint} failed: ${reason}`)
  } finally {
    clearTimeout(timer)
  }
}

// A listening socket is not a ready browser: Chromium binds the port before it
// can answer DevTools. Readiness means /json/version answered with a browser
// websocket endpoint, which is what the first targets are created against.
async function probeDevToolsVersion(candidate, timeoutMs) {
  if (!isLoopbackHost(candidate.host)) {
    throw Error(`ignored non-loopback DevTools host ${candidate.host}:${candidate.port}`)
  }
  const endpoint = `http://${candidate.host}:${candidate.port}/json/version`
  const version = await fetchJson(endpoint, timeoutMs)
  if (typeof version?.webSocketDebuggerUrl !== 'string' || !version.webSocketDebuggerUrl) {
    throw Error(`${endpoint} replied without a browser webSocketDebuggerUrl`)
  }
  return version
}

async function devToolsCandidates({ announced, profileDirectory, previousActivePort, launchPort, probes }) {
  const candidates = []
  const nonLoopback = probes.nonLoopback ?? []
  const add = candidate => {
    if (!isLoopbackHost(candidate.host)) {
      const ignored = `ws://${candidate.host}:${candidate.port} (ignored non-loopback host)`
      if (!nonLoopback.includes(ignored)) nonLoopback.push(ignored)
      return
    }
    if (!candidates.some(other => other.host === candidate.host && other.port === candidate.port)) candidates.push(candidate)
  }
  probes.stderr = announced
    ? `${announced.channel}: ws://${announced.host}:${announced.port}/devtools/browser/...`
    : 'no "DevTools listening on ws://" line'
  probes.launchPort = launchPort ? `127.0.0.1:${launchPort}` : 'not requested (no --remote-debugging-port=0 launch argument)'
  if (launchPort) add({ host: '127.0.0.1', port: launchPort, source: remoteDebuggingPortSwitch })
  if (announced) add({ host: announced.host, port: announced.port, source: announced.channel })
  if (profileDirectory) {
    const active = await readActivePort(profileDirectory)
    const path = join(profileDirectory, devToolsActivePortName)
    if (!active) {
      probes.activePort = `${path} (missing)`
    } else {
      const fresh = !previousActivePort || active.port !== previousActivePort.port ||
        active.modifiedMs > previousActivePort.modifiedMs ||
        active.uuid !== previousActivePort.uuid || active.content !== previousActivePort.content
      probes.activePort = `${path} (port ${active.port}${fresh ? '' : ', written before this launch'})`
      if (fresh) add({ host: '127.0.0.1', port: active.port, source: path })
    }
  } else {
    probes.activePort = `${devToolsActivePortName} not read (launch arguments carry no --user-data-dir)`
  }
  probes.nonLoopback = nonLoopback
  return candidates
}

// Used only by the real Host acceptance commands. Each caller owns an isolated
// profile and process; this helper never attaches to a user's existing browser.
export async function launchAcceptanceBrowser({ executable, args, env = process.env, startupBudgetMs = 15000 }) {
  assert.ok(Number.isSafeInteger(startupBudgetMs) && startupBudgetMs > 0 && startupBudgetMs <= 60000, 'browser startup budget must be bounded to at most 60 seconds')
  const startedAt = Date.now()
  const { args: launchArgs, port: launchPort } = await rewriteZeroRemoteDebuggingPort(args)
  const profileDirectory = userDataDirectory(launchArgs)
  // Snapshot before spawning so a profile reused across launches cannot hand
  // this launch the previous browser's endpoint.
  const previousActivePort = await readActivePort(profileDirectory)
  const child = spawn(executable, launchArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  // Crashpad may inherit stderr beyond Chrome's lifetime. Wait for our process,
  // then close the log pipes instead of waiting indefinitely for that descendant.
  let launchError
  let exited
  const closed = new Promise(resolve => {
    child.once('exit', (code, signal) => { exited = { code, signal }; resolve() })
    child.once('error', error => { launchError = error; resolve() })
  })
  let log = ''
  let announcedDevTools
  const announcementCarry = { stdout: '', stderr: '' }
  const collect = channel => chunk => {
    const text = String(chunk)
    log = (log + text).slice(-65_000)
    // Capture the announcement as it arrives, independently of the rolling log.
    // A burst of later output must never evict the only endpoint we were given.
    const combined = announcementCarry[channel] + text
    const matches = [...combined.matchAll(devToolsListening)]
    if (matches.length) {
      const match = matches[matches.length - 1]
      announcedDevTools = { host: match[1], port: Number(match[2]), channel }
    }
    announcementCarry[channel] = combined.slice(-512)
  }
  child.stdout?.on('data', collect('stdout'))
  child.stderr?.on('data', collect('stderr'))
  let socket
  const close = async () => {
    socket?.close()
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000)
    try { await closed } finally { clearTimeout(timer); child.stdout?.destroy(); child.stderr?.destroy() }
  }
  const reportedExit = () => child.exitCode ?? exited?.code ?? 'none'
  const reportedSignal = () => child.signalCode ?? exited?.signal ?? 'none'
  const elapsed = () => Date.now() - startedAt
  const stopReason = () => {
    if (launchError) return `spawn failed: ${launchError.message ?? launchError}`
    if (exited) return `process exited (exit=${reportedExit()}, signal=${reportedSignal()})`
    return 'budget exhausted'
  }
  const timing = () => `elapsed=${elapsed()}ms budget=${startupBudgetMs}ms stop=${stopReason()}`
  const startupFailure = (summary, probes) => [
    `${summary} within ${startupBudgetMs}ms (${timing()})`,
    `executable=${executable}`,
    `exit=${reportedExit()} signal=${reportedSignal()}`,
    `port channels: launch ${probes.launchPort}; stderr ${probes.stderr}; ${devToolsActivePortName} ${probes.activePort}`,
    `non-loopback ignored: ${probes.nonLoopback?.length ? probes.nonLoopback.join(', ') : 'none'}`,
    `last probe: ${probes.probe ?? 'none'}`,
    `log tail:\n${log.slice(-2000) || '(no output)'}`
  ].join('\n')
  try {
    const deadline = Date.now() + startupBudgetMs
    const probes = { stderr: 'none', activePort: 'none', nonLoopback: [], probe: null }
    let ready
    let exitedAt
    while (Date.now() < deadline) {
      if (launchError) throw launchError
      if (exited && exitedAt === undefined) exitedAt = Date.now()
      for (const candidate of await devToolsCandidates({ announced: announcedDevTools, profileDirectory, previousActivePort, launchPort, probes })) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        try {
          ready = { ...candidate, version: await probeDevToolsVersion(candidate, Math.min(1000, remaining)) }
          break
        } catch (error) {
          probes.probe = error.message
        }
      }
      if (ready) break
      if (exited && Date.now() - exitedAt >= exitGraceMs) break
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await pause(Math.min(probeIntervalMs, remaining))
    }
    if (!ready) throw Error(startupFailure('Acceptance browser DevTools did not become ready', probes))
    let target
    let targets = []
    let targetError
    while (!target && Date.now() < deadline) {
      try {
        targets = await fetchJson(`http://${ready.host}:${ready.port}/json`, Math.min(1000, deadline - Date.now()))
        target = targets.find(item => item.type === 'page' && item.webSocketDebuggerUrl)
      } catch (error) {
        targetError = error
      }
      const remaining = deadline - Date.now()
      if (!target && remaining > 0) await pause(Math.min(probeIntervalMs, remaining))
    }
    if (!target) throw Error([
      `Acceptance browser exposed no page DevTools target within ${startupBudgetMs}ms (${timing()})`,
      `browser endpoint: http://${ready.host}:${ready.port} (${ready.version.webSocketDebuggerUrl})`,
      `targets: ${targets.map(item => item.type).join(', ') || 'none'}`,
      `last probe: ${targetError?.message ?? 'none'}`
    ].join('\n'))
    const targetUrl = target.webSocketDebuggerUrl
    let targetHost
    try {
      targetHost = new URL(targetUrl).hostname
    } catch {
      targetHost = ''
    }
    if (!isLoopbackHost(targetHost)) {
      throw Error([
        `Acceptance browser page target is not loopback and was ignored: ${targetUrl}`,
        `browser endpoint: http://${ready.host}:${ready.port}`,
        timing()
      ].join('\n'))
    }
    const openRemaining = deadline - Date.now()
    if (openRemaining <= 0) {
      throw Error(`Acceptance browser page target was found after the startup budget was exhausted: ${targetUrl} (${timing()})`)
    }
    const openTimeoutMs = Math.min(5000, Math.max(1, openRemaining))
    socket = new WebSocket(targetUrl)
    let openStop = 'socket error'
    try {
      const ws = socket
      await new Promise((resolve, reject) => {
        let timer
        const finish = (callback, value) => {
          clearTimeout(timer)
          ws.removeEventListener('open', onOpen)
          ws.removeEventListener('error', onError)
          ws.removeEventListener('close', onClose)
          callback(value)
        }
        const onOpen = () => finish(resolve)
        const onError = event => {
          openStop = 'socket error'
          finish(reject, Error(`WebSocket open failed: ${event?.error?.message ?? event?.message ?? 'error event'}`))
        }
        const onClose = event => {
          openStop = 'socket closed before open'
          finish(reject, Error(`WebSocket closed before open (code ${event?.code ?? 'none'})`))
        }
        ws.addEventListener('open', onOpen)
        ws.addEventListener('error', onError)
        ws.addEventListener('close', onClose)
        timer = setTimeout(() => {
          openStop = openRemaining <= openTimeoutMs ? 'budget exhausted' : 'websocket open timeout'
          finish(reject, Error(`WebSocket open timed out after ${openTimeoutMs}ms`))
        }, openTimeoutMs)
      })
    } catch (error) {
      const failedSocket = socket
      socket = undefined
      try {
        failedSocket?.addEventListener('error', () => {}, { once: true })
        failedSocket?.close()
      } catch {}
      throw Error(`${error?.message ?? error}; target=${targetUrl}; elapsed=${elapsed()}ms budget=${startupBudgetMs}ms stop=${openStop}`)
    }
    let id = 0
    const pending = new Map()
    const errors = []
    const responses = []
    const fileChoosers = []
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      const request = pending.get(message.id)
      if (request) {
        pending.delete(message.id)
        clearTimeout(request.timer)
        message.error ? request.reject(message.error) : request.resolve(message.result)
      }
      if (message.method === 'Runtime.exceptionThrown') {
        errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text)
      }
      if (message.method === 'Page.fileChooserOpened') fileChoosers.push(message.params)
      if (message.method === 'Network.responseReceived') {
        const { response, requestId } = message.params
        const path = new URL(response.url).pathname
        if (path.startsWith('/api/')) responses.push({ requestId, path: path.startsWith('/api/v1/downloads/') ? '/api/v1/downloads/[redacted]' : path, status: response.status })
      }
    })
    socket.addEventListener('close', () => {
      for (const request of pending.values()) {
        clearTimeout(request.timer)
        request.reject(Error('Acceptance browser closed'))
      }
      pending.clear()
    })
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const requestId = ++id
      const timer = setTimeout(() => { pending.delete(requestId); reject(Error(`CDP timed out: ${method}`)) }, 20_000)
      pending.set(requestId, { resolve, reject, timer })
      socket.send(JSON.stringify({ id: requestId, method, params }))
    })
    await send('Page.enable')
    await send('Runtime.enable')
    await send('Network.enable')
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 920, deviceScaleFactor: 1, mobile: false })
    const evaluate = async expression => {
      const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    return {
      send, evaluate, errors, responses, fileChoosers, close,
      async key(key) {
        const params = { key, code: key, windowsVirtualKeyCode: key === 'Enter' ? 13 : 27 }
        await send('Input.dispatchKeyEvent', { type: 'keyDown', ...params })
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...params })
      },
      async click(expression) {
        let point = await evaluate(`(() => { const e = ${expression}; if (!e) throw Error('Click target missing: ' + ${JSON.stringify(expression)}); e.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width/2, y: r.y + r.height/2 } })()`)
        // Native pointers enter the target before pressing. This also reveals
        // production hover controls whose pointer-events are otherwise disabled.
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
        await evaluate('new Promise(resolve => requestAnimationFrame(() => resolve(true)))')
        // Panel expansion can move a target after scrolling. Press its settled
        // location rather than the pre-layout position of another control.
        for (let attempt = 0; attempt < 10; attempt++) {
          await pause(50)
          const next = await evaluate(`(()=>{const r=(${expression}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`)
          const settled = Math.abs(next.x-point.x)<1 && Math.abs(next.y-point.y)<1
          point = next
          if (settled) break
        }
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 })
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 })
      },
      async wait(expression, timeout = 12_000) {
        const deadline = Date.now() + timeout
        while (Date.now() < deadline) {
          try { if (await evaluate(expression)) return }
          catch (error) {
            // A reload replaces CDP's execution context before the new document
            // is ready. Retry only that transition, never application failures.
            if (!/Execution context was destroyed|Cannot find context|Inspected target navigated or closed/.test(error?.message ?? String(error))) throw error
          }
          if (errors.length) throw Error(errors.join('\n'))
          await pause(100)
        }
        throw Error(`Timed out: ${expression}\n${await evaluate('document.body.innerText.slice(-4000)')}`)
      },
      async setFiles(selector, files) {
        const { root } = await send('DOM.getDocument')
        const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector })
        assert.ok(nodeId, `Missing file input: ${selector}`)
        await send('DOM.setFileInputFiles', { nodeId, files })
      },
      async capture(path) {
        const reply = await send('Page.captureScreenshot', { format: 'png' })
        await writeFile(path, Buffer.from(reply.data, 'base64'))
      }
    }
  } catch (error) {
    await close()
    throw error
  }
}

/**
 * Sign in to WebLogin with a Personal Desktop administrator token using real pointer input.
 * Works both when WebLogin shows the legacy direct token form (`!wired`) and when the token
 * form lives inside the collapsible `<details>` compatibility disclosure (`wired`).
 */
export async function signInWithAdministratorToken(browser, token, { timeoutMs = 30_000 } = {}) {
  await browser.wait(
    `document.querySelector('#administrator-token') !== null || document.querySelector('[data-testid="web-login-switch-token"]') !== null`,
    timeoutMs
  )
  const needsSwitch = await browser.evaluate(
    `document.querySelector('#administrator-token') === null && document.querySelector('[data-testid="web-login-switch-token"]') !== null`
  )
  if (needsSwitch) {
    await browser.click(`document.querySelector('[data-testid="web-login-switch-token"]')`)
  }
  await browser.wait(`document.querySelector('#administrator-token') !== null`, timeoutMs)
  const collapsed = await browser.evaluate(
    `document.querySelector('#administrator-token')?.closest('details:not([open])') !== null`
  )
  if (collapsed) {
    await browser.click(
      `document.querySelector('#administrator-token')?.closest('details')?.querySelector('summary')`
    )
    await browser.wait(
      `(() => { const el = document.querySelector('#administrator-token'); return el !== null && el.getBoundingClientRect().height > 0 })()`,
      timeoutMs
    )
  }
  await browser.click(`document.querySelector('#administrator-token')`)
  await browser.send('Input.insertText', { text: token })
  const submitSelector = `document.querySelector('#administrator-token')?.closest('form')?.querySelector('button[type=submit]')`
  await browser.wait(
    `(() => { const btn = ${submitSelector}; return btn !== null && btn.disabled === false })()`,
    timeoutMs
  )
  await browser.click(submitSelector)
}
