import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { launchAcceptanceBrowser, pause } from '../../../lib/host-web-browser.mjs'
import { errorDetails } from './diagnostics.mjs'

const execute = promisify(execFile)
const viewports = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
  mobile: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }
}
const defaultMasks = ['input[type="password"]', '[autocomplete="current-password"]', '[autocomplete="new-password"]', '[name*="token" i]', '[id*="token" i]', '[name*="secret" i]', '[data-sensitive]']
const defaultBusy = ['[aria-busy="true"]', '[role="progressbar"]', '.spinner', '.skeleton', '.web-login-spinner', '.ln-chat-loading', '.ln-spinner', '.animate-spin', '.animate-pulse', '[data-loading="true"]']
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
// Chrome 158 headless screencast timestamps can move a few ms backwards when the compositor
// reorders frames; anything beyond this is a real non-monotonic recording and stays fatal.
const MAX_FRAME_JITTER_MS = 100
// Float-second CDP stamps show ~1e-12ms of representation noise on a 100ms difference. This
// tolerance is orders of magnitude below any real frame interval, so a genuine 100.25ms rewind fails.
const TIMESTAMP_PRECISION_MS = 1e-6
const inside = (root, path) => { const part = relative(root, path); return part !== '' && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part) }
const safeName = value => {
  if (typeof value !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,160}$/u.test(value)) throw Error('Invalid evidence name')
  return value
}
const validCase = value => {
  if (typeof value !== 'string' || !/^[A-Z][A-Za-z0-9_-]{0,63}$/.test(value)) throw Error('Invalid case ID')
  return value
}
const pngSize = bytes => {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(pngSignature) || bytes.toString('ascii', 12, 16) !== 'IHDR') throw Error('Invalid PNG capture')
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
}
const chapterTime = ms => {
  const value = Math.floor(ms)
  return `${String(Math.floor(value / 3600000)).padStart(2, '0')}:${String(Math.floor(value / 60000) % 60).padStart(2, '0')}:${String(Math.floor(value / 1000) % 60).padStart(2, '0')}.${String(value % 1000).padStart(3, '0')}`
}

// Injected in every document/frame. CSS hides matching content synchronously and only the
// value pixels are removed: no opaque rectangle is painted over login fields, so a
// screenshot keeps the real form chrome while the entered credential stays invisible.
// Hiding (not covering) the value also preserves hit-testing/focus for real login interactions.
function installMasks(selectors) {
  if (window.__wave3Evidence) return
  for (const selector of selectors) document.querySelectorAll(selector)
  const root = document.createElement('div')
  root.setAttribute('data-wave3-evidence', '')
  const style = document.createElement('style')
  style.textContent = `:is(${selectors.join(',')}) { color:transparent!important; -webkit-text-fill-color:transparent!important; text-shadow:none!important; caret-color:transparent!important; }`
  root.append(style)
  let frame, badge, badgeTimer
  const render = () => {
    frame = undefined
    if (!document.documentElement) return
    if (!root.isConnected) document.documentElement.append(root)
  }
  const schedule = () => { if (frame === undefined) frame = requestAnimationFrame(render) }
  const observer = new MutationObserver(records => { if (records.some(record => !root.contains(record.target))) schedule() })
  observer.observe(document, { childList: true, subtree: true, attributes: true, characterData: true })
  addEventListener('scroll', schedule, true)
  addEventListener('resize', schedule)
  window.__wave3Evidence = {
    refresh: render,
    badge(label, until) {
      clearTimeout(badgeTimer)
      badge?.remove()
      if (window !== window.top || !label || Date.now() >= until) return
      badge = document.createElement('div')
      badge.textContent = label
      badge.style.cssText = 'position:fixed!important;top:12px!important;right:12px!important;background:#111!important;color:#fff!important;padding:6px 10px!important;font:16px monospace!important;z-index:2147483647!important;pointer-events:none!important;'
      root.append(badge)
      badgeTimer = setTimeout(() => badge?.remove(), until - Date.now())
    },
    close() {
      observer.disconnect(); cancelAnimationFrame(frame); clearTimeout(badgeTimer)
      removeEventListener('scroll', schedule, true); removeEventListener('resize', schedule)
      root.remove(); delete window.__wave3Evidence
    }
  }
  render()
}

// One event connection to the exact page owned by the existing launcher. No
// process launch, endpoint retries, target selection heuristics or extra library.
async function connectEvents({ debuggingPort: port, targetId, fetchImpl = fetch, Socket = WebSocket }) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid owned DevTools port')
  const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw Error('Owned DevTools target list unavailable')
  const target = (await response.json()).find(item => item.id === targetId && item.type === 'page')
  const url = new URL(target?.webSocketDebuggerUrl ?? 'invalid:')
  if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || Number(url.port) !== port) throw Error('Invalid owned page event endpoint')
  const socket = new Socket(url.href)
  const pending = new Map(), listeners = new Map()
  let nextId = 0, closed = false
  const rejectPending = () => {
    closed = true
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(Error('Evidence event socket closed')) }
    pending.clear()
  }
  socket.addEventListener('close', rejectPending)
  socket.addEventListener('error', rejectPending)
  socket.addEventListener('message', event => {
    let message
    try { message = JSON.parse(String(event.data)) } catch { socket.close(); rejectPending(); return }
    const request = pending.get(message.id)
    if (request) {
      pending.delete(message.id); clearTimeout(request.timer)
      message.error ? request.reject(Error(`Event CDP failed: ${request.method}`)) : request.resolve(message.result)
    }
    for (const listener of listeners.get(message.method) ?? []) listener(message.params)
  })
  try {
    await new Promise((resolveOpen, rejectOpen) => {
      const finish = error => {
        clearTimeout(timer)
        socket.removeEventListener('open', onOpen); socket.removeEventListener('error', onError); socket.removeEventListener('close', onError)
        error ? rejectOpen(error) : resolveOpen()
      }
      const onOpen = () => finish()
      const onError = () => finish(Error('Evidence event socket could not open'))
      const timer = setTimeout(() => finish(Error('Evidence event socket open timed out')), 5000)
      socket.addEventListener('open', onOpen); socket.addEventListener('error', onError); socket.addEventListener('close', onError)
    })
  } catch (error) { socket.close(); throw error }
  return {
    send(method, params = {}) {
      if (closed) return Promise.reject(Error('Evidence event socket closed'))
      return new Promise((resolveRequest, reject) => {
        const id = ++nextId
        const timer = setTimeout(() => { pending.delete(id); reject(Error(`Event CDP timed out: ${method}`)) }, 20000)
        pending.set(id, { method, resolve: resolveRequest, reject, timer })
        try { socket.send(JSON.stringify({ id, method, params })) }
        catch { pending.delete(id); clearTimeout(timer); reject(Error(`Event CDP send failed: ${method}`)) }
      })
    },
    on(method, listener) {
      if (!listeners.has(method)) listeners.set(method, new Set())
      listeners.get(method).add(listener)
      return () => listeners.get(method)?.delete(listener)
    },
    close() { listeners.clear(); rejectPending(); socket.close() }
  }
}

/**
 * Runner API: createBrowser(options); one fresh owned profile per identity.
 * screenshot({caseId, description, viewport='desktop'}) -> absolute PNG path;
 * startRecording({name, caseId,
 * fps=10, maxDurationMs=300000}); setCaseLabel(caseId) adds a chapter;
 * stopRecording() -> {videoPath, chaptersPath, ...metadata}. close() removes profiles and
 * raw frames: ALWAYS await close() for every context before scanning/manifesting.
 * on(method, listener) subscribes to the companion PAGE session and returns an
 * unsubscribe function. Network params include original URLs: never persist tokens.
 * Browser-domain download notifications are not guaranteed on this page session.
 * Default port 0 preserves launcher fallback; explicit debuggingPort callers own
 * host compatibility (nonzero ports do not use the launcher's rewrite-zero probe).
 * Dependencies (second argument) are fake-only seams, not another browser backend.
 */
export async function createBrowser(options, dependencies = {}) {
  const { out, executable, viewport = 'desktop', profileDirectory, debuggingPort, maskSelectors = [], busySelectors = defaultBusy, ffmpeg = 'ffmpeg', ffprobe = 'ffprobe' } = options
  if (!out || !executable || !viewports[viewport]) throw Error('out, executable and a supported viewport are required')
  if (debuggingPort !== undefined && (!Number.isInteger(debuggingPort) || debuggingPort < 1 || debuggingPort > 65535)) throw Error('Invalid debuggingPort')
  const { launch = launchAcceptanceBrowser, connect = connectEvents, run = execute, now = () => performance.now(), sleep = pause, setTimer = setTimeout, clearTimer = clearTimeout } = dependencies
  const masks = [...defaultMasks, ...maskSelectors]
  if (!Array.isArray(maskSelectors) || !Array.isArray(busySelectors) || [...masks, ...busySelectors].some(value => typeof value !== 'string' || !value.trim())) throw Error('Selectors must be nonempty strings')
  await mkdir(resolve(out), { recursive: true })
  const output = await realpath(resolve(out))
  const fixture = await mkdtemp(join(output, '.browser-'))
  let profile, launcher, events, recording, label, maskScript, badgeScript, closePromise
  const subscriptions = []
  const requests = new Map()
  let lastNetwork = now()
  const metrics = viewports[viewport]
  const evaluate = async expression => {
    try { return await launcher.evaluate(expression) } catch { throw Error('Evidence page evaluation failed') }
  }
  const send = async (method, params = {}) => {
    try { return await launcher.send(method, params) } catch { throw Error(`Evidence CDP failed: ${method}`) }
  }
  const artifact = async (path, extra) => {
    const bytes = await readFile(path)
    if (!bytes.length) throw Error('Empty evidence artifact')
    return { path, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), createdAt: new Date().toISOString(), ...extra }
  }
  const updateBadge = async until => {
    if (badgeScript) { await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: badgeScript }); badgeScript = undefined }
    const source = `window.__wave3Evidence?.badge(${JSON.stringify(label ?? '')}, ${until})`
    if (until > Date.now()) badgeScript = (await send('Page.addScriptToEvaluateOnNewDocument', { source })).identifier
    await evaluate(source)
  }
  const waitForStable = async ({ timeoutMs = 15000, quietMs = 500 } = {}) => {
    if (!(timeoutMs > 0) || !(quietMs >= 0)) throw Error('Invalid stability budget')
    const deadline = now() + timeoutMs
    let stableSince
    while (now() < deadline) {
      let ready = false
      try {
        ready = await evaluate(`(() => document.readyState === 'complete' && (!document.fonts || document.fonts.status === 'loaded') && !${JSON.stringify(busySelectors)}.some(selector => [...document.querySelectorAll(selector)].some(element => { const rect = element.getBoundingClientRect(), style = getComputedStyle(element); return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0' })))()`)
      } catch { /* Navigation can replace the execution context. A deadline still applies. */ }
      if (!requests.size && ready) {
        stableSince ??= now()
        if (now() - Math.max(lastNetwork, stableSince) >= quietMs) return
      } else stableSince = undefined
      await sleep(50)
    }
    let domDiag = null
    try {
      domDiag = await evaluate(`(() => ({ readyState: document.readyState, fonts: document.fonts ? document.fonts.status : 'none', busy: ${JSON.stringify(busySelectors)}.flatMap(selector => [...document.querySelectorAll(selector)].filter(element => { const rect = element.getBoundingClientRect(), style = getComputedStyle(element); return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0' }).map(element => ({ selector, tag: element.tagName, cls: String(element.className || '').slice(0, 80), text: (element.innerText || '').trim().slice(0, 60) }))) }))()`)
    } catch { /* best-effort diagnostic */ }
    throw Object.assign(Error('Evidence page did not reach network/DOM stability'), {
      details: {
        pendingRequests: [...requests.entries()].slice(0, 12).map(([id, info]) => ({ id, ...(typeof info === 'object' && info ? info : { loaderId: info }) })),
        lastNetworkAgoMs: Math.round(now() - lastNetwork),
        dom: domDiag
      }
    })
  }
  const wait = async (expression, timeoutMs = 12000) => {
    const deadline = now() + timeoutMs
    let lastError
    while (now() < deadline) {
      try { if (await evaluate(`Boolean((${expression}))`)) return } catch(error) { lastError = error }
      await sleep(100)
    }
    throw Object.assign(Error(`Evidence page condition timed out after ${timeoutMs}ms: ${expression}`), {cause:lastError})
  }
  const screenshot = async ({ caseId = label, description = 'page', viewport: shotViewport = 'desktop', quietMs } = {}) => {
    validCase(caseId); safeName(description)
    const shotMetrics = viewports[shotViewport]
    if (!shotMetrics) throw Error('Unsupported screenshot viewport')
    if (recording?.firstAt !== undefined) {
      const remaining = 3100 - (now() - recording.firstAt)
      if (remaining > 0) await sleep(remaining)
    } else if (recording) throw Error('Wait for the first recording frame before a screenshot')
    const path = join(output, 'screens', `${caseId}_${description}_${shotViewport}.png`)
    try {
      await send('Emulation.setDeviceMetricsOverride', shotMetrics)
      await waitForStable(quietMs !== undefined ? { quietMs } : undefined)
      await updateBadge(0)
      await evaluate('window.__wave3Evidence.refresh(); new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
      await mkdir(dirname(path), { recursive: true })
      // Reuse the launcher's Page.captureScreenshot implementation.
      await launcher.capture(path)
      const size = pngSize(await readFile(path))
      if (size.width !== shotMetrics.width * shotMetrics.deviceScaleFactor || size.height !== shotMetrics.height * shotMetrics.deviceScaleFactor) throw Error('Screenshot viewport mismatch')
      return path
    } catch (error) {
      // Preserve even a failed capture for local diagnosis; never destroy evidence.
      // Keep the structured cause reviewable without changing the established message.
      if (error && typeof error === 'object' && !error.details) { try { error.details = errorDetails(error) } catch { /* original error stays authoritative */ } }
      throw error
    }
    finally { await send('Emulation.setDeviceMetricsOverride', metrics) }
  }
  const stopRecording = () => {
    const current = recording
    if (!current) return Promise.reject(Error('No recording has been started'))
    if (current.done) return current.done
    current.done = (async () => {
      clearTimer(current.limitTimer)
      const stoppedAt = now()
      current.stage = 'finalize'
      try {
        await events.send('Page.stopScreencast')
        current.unsubscribe()
        await current.queue
        if (current.error) throw current.error
        if (current.firstAt === undefined || !current.frames.length) throw Error('Recording received no frames')
        const durationMs = Math.max(stoppedAt - current.firstAt, current.frames.at(-1).atMs + 1000 / current.fps)
        if (durationMs < 3000) throw Error('Recording must include the first three seconds')
        if (durationMs > current.maxDurationMs) throw Error('Recording exceeded its duration limit')
        // ffconcat durations preserve CDP time gaps. The final duplicate supplies
        // the static tail; CFR output duplicates frames, never speeds up actions.
        const lines = ['ffconcat version 1.0']
        for (let index = 0; index < current.frames.length; index++) {
          const frame = current.frames[index]
          const end = current.frames[index + 1]?.atMs ?? durationMs
          lines.push(`file '${frame.name}'`, `duration ${((end - frame.atMs) / 1000).toFixed(6)}`)
        }
        lines.push(`file '${current.frames.at(-1).name}'`)
        const concat = join(current.directory, 'frames.txt')
        await writeFile(concat, lines.join('\n') + '\n')
        const encoded = join(current.directory, 'encoded.mp4')
        // ffmpeg/ffprobe are external processes: a failure here is not evidence of an
        // incomplete flow. The raw frames are copied out of the temporary profile and
        // kept (never deleted), so the recording stays reconstructable.
        let stream, measuredFps, measuredMs
        try {
          current.stage = 'ffmpeg'
          await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '1', '-i', concat,
            '-vf', `scale=1440:900:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1440:900:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${current.fps},format=yuv420p`,
            '-t', (durationMs / 1000).toFixed(6), '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-movflags', '+faststart', encoded], { timeout: 180000, maxBuffer: 256 * 1024, windowsHide: true })
          current.stage = 'ffprobe'
          const { stdout } = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,avg_frame_rate:format=duration', '-of', 'json', encoded], { timeout: 15000, maxBuffer: 65536, windowsHide: true })
          const probed = JSON.parse(stdout)
          stream = probed.streams?.[0]
          const [numerator, denominator = '1'] = String(stream?.avg_frame_rate ?? '').split('/')
          measuredFps = Number(numerator) / Number(denominator)
          measuredMs = Number(probed.format?.duration) * 1000
        } catch (encodeError) {
          current.encodeFailure = true
          try {
            await mkdir(join(output, 'videos'), { recursive: true })
            const framesCopy = join(output, 'videos', `${current.name}.frames`)
            await cp(current.directory, framesCopy, { recursive: true })
            current.framesCopy = framesCopy
          } catch (copyError) { current.framesCopyError = errorDetails(copyError).message }
          throw encodeError
        }
        if (stream?.codec_name !== 'h264' || !(stream.width >= 1280) || !(stream.height >= 800) || !(measuredFps >= 10) || !(measuredMs > 0) || measuredMs > current.maxDurationMs || Math.abs(measuredMs - durationMs) > 250) throw Error('Encoded recording does not meet evidence requirements')
        await mkdir(join(output, 'videos'), { recursive: true })
        const path = join(output, 'videos', `${current.name}.mp4`)
        const chaptersPath = join(output, 'videos', `${current.name}.chapters.txt`)
        // Publication only after successful encoding/probing. Do not copy raw
        // frames/profiles into a manifest or return encoder stderr containing data.
        await writeFile(path, await readFile(encoded), { flag: 'wx' })
        current.published = path
        await writeFile(chaptersPath, current.chapters.map(chapter => `${chapterTime(chapter.atMs)} ${chapter.caseId}`).join('\n') + '\n', { flag: 'wx' })
        current.publishedChapters = chaptersPath
        return await artifact(path, { videoPath: path, caseId: current.caseId, chaptersPath, durationMs: measuredMs, fps: measuredFps, width: stream.width, height: stream.height, chapters: current.chapters })
      } catch (error) {
        // Published media is never deleted on a later failure: the recording stays as
        // evidence (manifest inventory) with an explicit failure receipt beside it, and
        // the case still fails because no unverified video may be presented as proof.
        const details = errorDetails(error)
        const failurePath = join(output, 'videos', `${current.name}.failure.json`)
        const record = { name: current.name, caseId: current.caseId, stage: current.stage ?? null,
          videoPath: current.published ?? null, chaptersPath: current.publishedChapters ?? null,
          framesPath: current.framesCopy ?? null, framesCopyError: current.framesCopyError ?? null, error: details }
        try {
          await mkdir(join(output, 'videos'), { recursive: true })
          await writeFile(failurePath, JSON.stringify(record, null, 2) + '\n')
        } catch { /* the original failure stays authoritative */ }
        // The surfaced message stays fixed for encoder/probe failures: external tool stderr may
        // carry data, so it is retained only in the failure receipt, never echoed as the error.
        throw Object.assign(Error(current.error?.message ?? 'Evidence recording finalization failed'), { details, failurePath })
      } finally {
        current.unsubscribe()
        await current.queue
        await updateBadge(0).catch(() => {})
        // Keep the ffmpeg/ffprobe failure frames (already copied out above); every other
        // path removes only the temporary frame directory, never a published video.
        if (!current.encodeFailure) await rm(current.directory, { recursive: true, force: true })
      }
    })()
    // The automatic duration limit must not create an unhandled rejection.
    current.done.catch(() => {})
    return current.done
  }
  const close = () => closePromise ??= (async () => {
    let failure
    try { if (recording) await stopRecording() } catch (error) { failure = error }
    for (const unsubscribe of subscriptions) unsubscribe()
    events?.close()
    try {
      if (launcher) {
        if (maskScript) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: maskScript }).catch(() => {})
        await evaluate('window.__wave3Evidence?.close()').catch(() => {})
        await launcher.close()
      }
    } catch (error) { failure ??= error }
    finally {
      const rmRetry = async target => {
        for (let i = 0; i < 25; i++) {
          try { await rm(target, { recursive: true, force: true }); return }
          catch (err) {
            if (i === 24 || (err?.code !== 'ENOTEMPTY' && err?.code !== 'EBUSY')) throw err
            await pause(150)
          }
        }
      }
      try { if (profile) await rmRetry(profile) }
      finally { await rmRetry(fixture) }
    }
    if (failure) throw failure
  })()
  try {
    if (profileDirectory) {
      const candidate = resolve(profileDirectory)
      const parent = await realpath(dirname(candidate))
      if (!inside(output, candidate) || (parent !== output && !inside(output, parent))) throw Error('Profile must be a fresh directory under out')
      await mkdir(candidate) // Refuse existing/personal profiles; do not claim ownership.
      profile = candidate
    } else {
      profile = join(fixture, 'profile')
      await mkdir(profile)
    }
    launcher = await launch({ executable, args: ['--headless=new', '--enable-automation', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${debuggingPort ?? 0}`, `--user-data-dir=${profile}`, 'about:blank'], startupBudgetMs: options.startupBudgetMs ?? 15000 })
    // Let the immutable launcher rewrite zero and retain its silent-host probe.
    // Read Chrome's actual arguments, not a possibly absent ActivePort file.
    let ownedPort = debuggingPort
    if (ownedPort === undefined) {
      const commandLine = await send('Browser.getBrowserCommandLine')
      const argument = commandLine.arguments?.find(value => value.startsWith('--remote-debugging-port='))
      ownedPort = Number(argument?.slice('--remote-debugging-port='.length))
      if (!Number.isInteger(ownedPort) || ownedPort < 1 || ownedPort > 65535) throw Error('Browser command line has no rewritten DevTools port')
    }
    const { targetInfo } = await send('Target.getTargetInfo')
    events = await connect({ profileDirectory: profile, debuggingPort: ownedPort, targetId: targetInfo.targetId, fetchImpl: dependencies.fetch, Socket: dependencies.Socket })
    let mainFrameId = (await send('Page.getFrameTree').catch(() => null))?.frameTree?.frame?.id ?? null
    subscriptions.push(events.on('Network.requestWillBeSent', ({ requestId, type, loaderId, frameId, request }) => {
      lastNetwork = now()
      // Dedicated worker bootstrap scripts (loaderId === '') and cross-origin OOPIF
      // subframe document navigations complete on their own CDP targets, never emitting
      // Network.loadingFinished on the parent page session.
      const workerScript = type === 'Script' && loaderId === ''
      const subframeDoc = type === 'Document' && Boolean(frameId && mainFrameId && frameId !== mainFrameId)
      if (type === 'WebSocket' || type === 'EventSource' || workerScript || subframeDoc) requests.delete(requestId)
      else requests.set(requestId, { loaderId: loaderId ?? null, type: type ?? null, url: typeof request?.url === 'string' ? request.url.split('?')[0].slice(0, 140) : null })
    }))
    const finished = ({ requestId }) => { if (requests.delete(requestId)) lastNetwork = now() }
    subscriptions.push(events.on('Network.loadingFinished', finished), events.on('Network.loadingFailed', finished))
    subscriptions.push(events.on('Network.responseReceived', ({ requestId, response }) => {
      if (response.mimeType?.split(';')[0].trim().toLowerCase() === 'text/event-stream') finished({ requestId })
    }))
    subscriptions.push(events.on('Page.frameNavigated', ({ frame }) => {
      if (!frame || frame.parentId || !frame.loaderId) return
      if (frame.id) mainFrameId = frame.id
      let cleared = false
      for (const [id, info] of requests) {
        const loader = typeof info === 'object' && info ? info.loaderId : info
        if (loader !== frame.loaderId) { requests.delete(id); cleared = true }
      }
      if (cleared) lastNetwork = now()
    }))
    await events.send('Page.enable')
    await events.send('Network.enable')
    await events.send('Log.enable').catch(() => {})
    await events.send('Runtime.enable').catch(() => {})
    await send('Emulation.setDeviceMetricsOverride', metrics)
    const source = `(${installMasks.toString()})(${JSON.stringify(masks)})`
    maskScript = (await send('Page.addScriptToEvaluateOnNewDocument', { source })).identifier
    await evaluate(source)
    return {
      send, evaluate, wait, waitForStable, screenshot, close,
      on: (method, listener) => events.on(method, listener),
      getResponseBody: requestId => events.send('Network.getResponseBody', { requestId }),
      click: expression => launcher.click(expression),
      setFiles: (selector, files) => launcher.setFiles(selector, files),
      key: key => launcher.key(key),
      async navigate(url) {
        const reply = await send('Page.navigate', { url })
        if (reply.errorText || reply.isDownload) throw Error('Evidence navigation did not open a page')
        await waitForStable()
      },
      async setCaseLabel(caseId) {
        label = validCase(caseId)
        if (recording && !recording.done) {
          const atMs = recording.firstAt === undefined ? 0 : now() - recording.firstAt
          if (atMs > recording.maxDurationMs) throw Error('Recording exceeded its duration limit')
          recording.chapters.push({ atMs, caseId: label })
          await updateBadge(recording.badgeUntil)
        }
      },
      async startRecording({ name, caseId = label, fps = 10, maxDurationMs = 300000, firstFrameTimeoutMs = 10000 } = {}) {
        safeName(name); validCase(caseId)
        if (!Number.isInteger(fps) || fps < 10 || fps > 60 || !Number.isInteger(maxDurationMs) || maxDurationMs < 3000 || maxDurationMs > 300000) throw Error('Invalid recording limits')
        if (!Number.isInteger(firstFrameTimeoutMs) || firstFrameTimeoutMs < 1 || firstFrameTimeoutMs > 30000) throw Error('Invalid first-frame timeout')
        if (recording && !recording.done) throw Error('A recording is already active')
        if (recording) await recording.done
        await waitForStable()
        label = caseId
        const current = recording = { name, caseId, fps, maxDurationMs, directory: await mkdtemp(join(fixture, 'frames-')), frames: [], chapters: [{ atMs: 0, caseId }], queue: Promise.resolve(), badgeUntil: Date.now() + 3000 }
        let resolveFirstFrame, rejectFirstFrame, firstFrameTimer
        const firstFrame = new Promise((resolveReady, rejectReady) => { resolveFirstFrame = resolveReady; rejectFirstFrame = rejectReady })
        firstFrame.catch(() => {})
        current.unsubscribe = events.on('Page.screencastFrame', params => {
          current.queue = current.queue.then(async () => {
            try {
              if (current.error) return
              const timestamp = params.metadata?.timestamp
              if (!Number.isFinite(timestamp)) throw Error('Recording frame has no timestamp')
              if (current.firstAt === undefined) {
                current.firstAt = now(); current.firstTimestamp = timestamp
                current.badgeUntil = Date.now() + 3000
                await updateBadge(current.badgeUntil)
              }
              const atMs = (timestamp - current.firstTimestamp) * 1000
              // Chrome 158's compositor re-emits frames with a timestamp a few ms behind the last
              // one. A real rewind (or a negative stamp) is still fatal; sub-100ms jitter is dropped.
              const rewindMs = current.frames.length ? current.frames.at(-1).atMs - atMs : 0
              if (atMs < 0 || rewindMs > MAX_FRAME_JITTER_MS + TIMESTAMP_PRECISION_MS) throw Error('Recording frame timestamps are not increasing')
              if (current.frames.length && atMs <= current.frames.at(-1).atMs) return
              if (atMs >= maxDurationMs) throw Error('Recording exceeded its duration limit')
              const bytes = Buffer.from(params.data, 'base64')
              pngSize(bytes)
              const frameName = `${String(current.frames.length).padStart(6, '0')}.png`
              await writeFile(join(current.directory, frameName), bytes)
              current.frames.push({ name: frameName, atMs })
            } catch (error) { current.error = error }
            finally {
              await events.send('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => { current.error ??= Error('Recording frame acknowledgement failed') })
              if (current.error) rejectFirstFrame(current.error)
              else resolveFirstFrame()
            }
          })
        })
        current.limitTimer = setTimer(() => { current.error ??= Error('Recording reached its duration limit; flow is incomplete'); stopRecording().catch(() => {}) }, maxDurationMs)
        try {
          await updateBadge(current.badgeUntil)
          firstFrameTimer = setTimer(() => {
            current.error ??= Error('Evidence recording first frame timed out')
            rejectFirstFrame(current.error)
          }, firstFrameTimeoutMs)
          await events.send('Page.startScreencast', { format: 'png', maxWidth: 1440, maxHeight: 900, everyNthFrame: 1 })
          await firstFrame
        } catch {
          current.error ??= Error('Could not start evidence recording')
          await stopRecording().catch(() => {})
          throw current.error
        } finally { clearTimer(firstFrameTimer) }
      },
      stopRecording
    }
  } catch (error) {
    await close().catch(() => {})
    throw error
  }
}
