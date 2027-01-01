import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { preview } from 'vite'
import { launchAcceptanceBrowser, pause } from '../lib/host-web-browser.mjs'

const out = resolve(import.meta.dirname, '../../_artifacts/ui-geometry/showcase')
await mkdir(out, { recursive: true })
const tmp = await mkdtemp(join(out, 'capture-'))
const clips = []
let server, browser
try {
  server = await preview({ configFile: join(import.meta.dirname, 'vite.config.mjs'),
    preview: { host: '127.0.0.1', port: 0, open: false }, logLevel: 'error' })
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await launchAcceptanceBrowser({ executable: process.env.CHROME_PATH || 'google-chrome', startupBudgetMs: 30000,
    args: ['--headless=new', '--disable-dev-shm-usage', '--no-first-run', '--disable-background-networking',
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), '--user-data-dir=' + join(tmp, 'profile'), '--remote-debugging-port=0', 'about:blank'] })
  const q = s => 'document.querySelector(' + JSON.stringify(s) + ')'
  const wait = s => browser.wait(q(s) + '?.getBoundingClientRect().width > 0')
  async function clickElement(expression, dispatch = () => browser.click(expression)) {
    await browser.evaluate(`(() => {
      const intended = ${expression}
      const name = e => e instanceof Element ? { tag: e.localName, classes: [...e.classList],
        control: e.closest('button,[role=menuitem]')?.getAttribute('aria-label') ?? null } : null
      const aim = () => {
        const r = intended.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
        return { center: [x, y], centerHit: name(document.elementFromPoint(x, y)) }
      }
      const row = { intended: name(intended), ...aim(), pointerdown: null, click: null }
      const record = e => {
        if (e.type === 'pointerdown') Object.assign(row, aim())
        row[e.type] = { point: [e.clientX, e.clientY], pointer: e.pointerType, target: name(e.target),
          hit: name(document.elementFromPoint(e.clientX, e.clientY)) }
      }
      for (const type of ['pointerdown', 'click']) window.addEventListener(type, record, { capture: true, passive: true })
      window.finishShowcaseClick = () => {
        for (const type of ['pointerdown', 'click']) window.removeEventListener(type, record, true)
        delete window.finishShowcaseClick
        return row
      }
    })()`)
    try { await dispatch() } finally {
      const witness = await browser.evaluate('window.finishShowcaseClick()').catch(error => ({ diagnosticError: String(error) }))
      console.log('click-hit ' + JSON.stringify({ expression, ...witness }))
    }
  }
  const click = async s => { await wait(s); await clickElement(q(s)) }
  let view, imageStep = Promise.resolve()
  // The recorder and scene driver share the same CDP viewport; a failed change must stop all subsequent captures.
  const orderedImageStep = action => (imageStep = imageStep.then(action))
  async function checkView({ width, height, deviceScaleFactor }) {
    const [w, h, dpr] = await browser.evaluate('[innerWidth, innerHeight, devicePixelRatio]')
    if (w !== width || h !== height || dpr !== deviceScaleFactor)
      throw Error('Viewport requested ' + width + 'x' + height + '@' + deviceScaleFactor + ', actual ' + w + 'x' + h + '@' + dpr)
  }
  const screenshot = () => orderedImageStep(async () => {
    await checkView(view)
    const { data } = await browser.send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, captureBeyondViewport: false })
    const png = Buffer.from(data, 'base64'), w = png.readUInt32BE(16), h = png.readUInt32BE(20)
    if (w !== view.width * view.deviceScaleFactor || h !== view.height * view.deviceScaleFactor)
      throw Error('PNG viewport mismatch for ' + view.width + 'x' + view.height + '@' + view.deviceScaleFactor + ': ' + w + 'x' + h)
    return png
  })
  const still = async name => writeFile(join(out, name + '.png'), await screenshot())
  const end = async name => { await pause(1000); await still(name); console.log(name) }
  const mouse = (type, fields) => browser.send('Input.dispatchMouseEvent', { type, ...fields })
  const viewport = (width, height) => orderedImageStep(async () => {
    const mobile = width <= 520, requested = { width, height, deviceScaleFactor: 1 }
    await browser.send('Emulation.setDeviceMetricsOverride', { ...requested, mobile })
    await browser.send('Emulation.setTouchEmulationEnabled', { enabled: mobile })
    await checkView(requested)
    view = requested
    console.log('Viewport verified: ' + width + 'x' + height + '@' + view.deviceScaleFactor)
  })
  const open = async theme => {
    await viewport(1440, 900)
    const url = origin + '/?theme=' + theme
    await browser.send('Page.navigate', { url })
    await browser.wait('location.href === ' + JSON.stringify(url) + ' && typeof window.geometryPending === "function"')
    await wait('.ln-app[data-theme="' + theme + '"] [data-message-id="answer"]')
    await browser.evaluate('document.fonts.ready.then(() => true)')
    await browser.evaluate('window.geometryPending(false)')
    await click('.ln-sidebar-work')
    await browser.wait(q('.ln-inspector-header-actions .ln-text-action') + '?.textContent.includes("通行证 · 1")')
  }
  async function profile(prefix) {
    await pause(1000)
    await click('[data-testid="sidebar-account-trigger"]'); await wait('.ln-profile-menu')
    await pause(1000); await still(prefix + '-profile-open')
    await browser.key('Escape'); await browser.wait('!' + q('.ln-profile-menu'))
  }
  const handle = '[role="separator"][aria-label="调整右侧工作栏宽度"]'
  async function traceSplit(stage) {
    const state = await browser.evaluate(`(() => {
      const frame = document.querySelector('.ln-frame'), rect = s => document.querySelector(s)?.getBoundingClientRect().width ?? null
      return { innerWidth, frameClasses: frame ? [...frame.classList] : null,
        overlay: frame?.hasAttribute('data-inspector-overlay') ?? null, frameWidth: rect('.ln-frame'), frameClientWidth: frame?.clientWidth ?? null,
        conversationWidth: rect('.ln-conversation'), inspectorWidth: rect('.ln-inspector'), sidebarWidth: rect('.ln-sidebar'),
        inspectorPreference: document.querySelector(${JSON.stringify(handle)})?.getAttribute('aria-valuenow') ?? null,
        expanded: !!document.querySelector('.ln-app.ln-inspector-expanded') }
    })()`)
    console.log('03-overlay ' + stage + ': ' + JSON.stringify(state))
  }
  async function dragTo(target, traceRelease = false) {
    await wait(handle)
    const { x, y, right } = await browser.evaluate('(() => {const r=' + q(handle) + '.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2,right:' + q('.ln-frame') + '.getBoundingClientRect().right}})()')
    await mouse('mouseMoved', { x, y }); await mouse('mousePressed', { button: 'left', buttons: 1, clickCount: 1, x, y })
    const to = Math.round(right - target)
    for (let step = 1; step <= 12; step++) {
      await mouse('mouseMoved', { button: 'left', buttons: 1, x: Math.round(x + (to - x) * step / 12), y }); await pause(65)
    }
    if (traceRelease) await traceSplit('before-mouseup')
    await mouse('mouseReleased', { button: 'left', clickCount: 1, x: to, y })
    if (traceRelease) await traceSplit('after-mouseup')
    await browser.wait('Math.abs(' + q('.ln-inspector') + '.getBoundingClientRect().width - ' + target + ') <= 1')
  }
  async function section(label) {
    if (await browser.evaluate(q('.ln-settings-panel') + '.hidden')) await click('.ln-settings-toggle')
    const button = '[...document.querySelectorAll(".ln-settings-item")].find(e => e.textContent.trim() === ' + JSON.stringify(label) + ')'
    await clickElement(button)
    await browser.wait(q('.ln-settings-title') + '?.textContent === ' + JSON.stringify(label))
  }
  function observeSettingsEntry() {
    const describe = e => {
      if (!(e instanceof Element)) return null
      const control = e.closest('button,[role=menuitem]')
      return { tag: e.localName, classes: [...e.classList], control: control?.getAttribute('aria-label') || control?.textContent.trim().slice(0, 48) || null }
    }
    const point = selector => {
      const el = document.querySelector(selector)
      if (!el) return null
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2
      const hit = document.elementFromPoint(x, y)
      const vv = window.visualViewport
      return { x, y, rect: r.toJSON(), dpr: window.devicePixelRatio,
        visualViewport: vv && { offsetLeft: vv.offsetLeft, offsetTop: vv.offsetTop, scale: vv.scale, width: vv.width, height: vv.height },
        target: describe(el), hit: describe(hit), ready: r.width > 0 && r.height > 0 && el.contains(hit) }
    }
    const events = [], types = ['pointerdown', 'pointerup', 'click']
    const record = e => events.push({ type: e.type, pointer: e.pointerType, x: e.clientX, y: e.clientY,
      target: describe(e.target), hit: describe(document.elementFromPoint(e.clientX, e.clientY)) })
    for (const type of types) window.addEventListener(type, record, { capture: true, passive: true })
    window.showcaseSettingsEntry = { point, finish(selector) {
      for (const type of types) window.removeEventListener(type, record, true)
      delete window.showcaseSettingsEntry
      const frame = document.querySelector('.ln-frame')
      return { viewport: [innerWidth, innerHeight], events, lastPoint: point(selector),
        overlay: frame?.hasAttribute('data-inspector-overlay') ?? null,
        children: [...(frame?.children || [])].map(e => ({ ...describe(e), width: e.getBoundingClientRect().width })),
        bodyWidth: document.querySelector('.ln-settings-body')?.getBoundingClientRect().width ?? null,
        section: document.querySelector('.ln-settings-title')?.textContent ?? null, savedSection: localStorage.getItem('loom.settings.section') }
    } }
  }
  async function preferences(scene) {
    await browser.evaluate('(' + observeSettingsEntry.toString() + ')()')
    let target, opened = false
    try {
      const settings = '[data-testid="sidebar-settings-trigger"]'
      const controls = await browser.evaluate('!!' + q(settings)) ? [settings] : ['.ln-chat-sidebar-toggle', settings]
      for (target of controls) {
        if (view.width > 520) { await click(target); continue }
        await wait(target)
        await browser.evaluate(q(target) + '.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"})')
        const point = 'window.showcaseSettingsEntry.point(' + JSON.stringify(target) + ')'
        await browser.wait(point + '?.ready')
        await clickElement(q(target), async () => {
          const selected = await browser.evaluate(point)
          if (!selected?.ready) throw Error('Settings touch target moved: ' + target)
          const params = { type: 'touchStart', touchPoints: [{ x: selected.x, y: selected.y }] }
          console.log(scene + ' Input.dispatchTouchEvent ' + JSON.stringify({ selector: target, selected, params }))
          await browser.send('Input.dispatchTouchEvent', params)
          await browser.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        })
      }
      await wait('.ln-settings-body'); opened = true
    } finally {
      const result = await browser.evaluate('window.showcaseSettingsEntry.finish(' + JSON.stringify(target) + ')')
        .catch(error => ({ diagnosticError: String(error) }))
      console.log(scene + ' settings entry ' + (opened ? 'opened: ' : 'failed: ') + JSON.stringify(result))
    }
    await section('偏好设置'); await wait('#notification-push-bark-server')
    await pause(700)
  }
  async function pushRows() {
    const body = q('.ln-settings-body'), heading = q('#settings-push')
    const distance = '(() => {const b=' + body + '.getBoundingClientRect(),h=' + heading + '.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2,dy:h.top-b.top-80}})()'
    for (let i = 0; i < 40; i++) {
      const { x, y, dy } = await browser.evaluate(distance)
      if (Math.abs(dy) < 12) break
      const before = await browser.evaluate(body + '.scrollTop')
      await mouse('mouseWheel', { x, y, deltaX: 0, deltaY: Math.sign(dy) * Math.min(260, Math.abs(dy)) })
      await pause(140)
      if (await browser.evaluate(body + '.scrollTop') === before) break
    }
    await browser.wait('(() => {const b=' + body + '.getBoundingClientRect(),h=' + heading + '.getBoundingClientRect();return h.top>=b.top && h.bottom<=b.bottom})()')
    await pause(1000)
  }
  async function settingsTour(prefix) {
    await preferences(prefix); await pushRows(); await still(prefix + '-device-push')
    await section('记忆'); await wait('.ln-mem-list')
  }

  // Sample the real viewport concurrently with input, including the middle of each drag.
  // Split only when the PNG dimensions change; ffmpeg's image sequence input assumes one size.
  async function record(actions) {
    let live = true, failure
    const frames = (async () => {
      while (live) {
        const start = performance.now()
        const png = await screenshot(), size = png.readUInt32BE(16) + 'x' + png.readUInt32BE(20)
        let clip = clips.at(-1)
        if (clip?.size !== size) {
          clip = { size, prefix: 'view-' + clips.length, count: 0 }; clips.push(clip)
        }
        await writeFile(join(tmp, clip.prefix + '-' + String(++clip.count).padStart(5, '0') + '.png'), png)
        await pause(Math.max(0, 100 - (performance.now() - start)))
      }
    })().catch(error => { failure = error })
    try { await actions() } finally { live = false; await frames }
    if (failure) throw failure
    if (browser.errors.length) throw Error(browser.errors.join('\n'))
  }

  await open('day')
  await record(async () => {
    await profile('01-day'); await end('01-day-chat')
    const original = Math.round(await browser.evaluate(q('.ln-inspector') + '.getBoundingClientRect().width'))
    const minimum = await browser.evaluate('Number(' + q(handle) + '.getAttribute("aria-valuemin"))')
    if (!(minimum > 0 && minimum < original)) throw Error('No usable Inspector resize range')
    await dragTo(minimum); await pause(1000); await still('02-inspector-min')
    try {
      await dragTo(original, true); await end('02-inspector-restored')
      await traceSplit('before-release-check')
      // The panel can already have its restored width during pointermove, before pointerup commits it.
      await browser.wait(q('.ln-frame:not(.ln-is-resizing) > ' + handle + '[aria-valuenow="' + original + '"]') + ' !== null')
      await traceSplit('before-shrink')
      for (const width of [1360, 1280, 1200, 1120, 1024]) { await viewport(width, 900); await pause(200) }
      await traceSplit('requested-1024')
      await wait('.ln-frame[data-inspector-overlay] > .ln-inspector')
      await browser.wait(q('.ln-conversation') + '.getBoundingClientRect().width >= 480')
    } catch (error) {
      await traceSplit('failure').catch(diagnostic => console.error('Could not inspect split:', diagnostic))
      throw error
    }
    await end('03-overlay-1024')
    await settingsTour('04-day'); await end('04-day-memory')
    await click('[data-testid="settings-close"]')
    await browser.wait('!' + q('.ln-settings-surface') + ' && !!' + q('.ln-frame:not([inert])'))
    await click('[data-testid="workspace-apps-toggle"]')
    await click('.ln-rail [aria-label="对话"]'); await wait('.ln-conversation')
    await click('.ln-sidebar [aria-label="收起会话列表"]')
    await viewport(390, 844); await browser.wait('innerWidth === 390 && !' + q('.ln-inspector'))
    await pause(1000); await still('05-phone-chat')
    await browser.evaluate('window.geometryPending(true)')
    await wait('.ln-review-dock'); await pause(1000); await still('05-phone-approval')
    await click('.ln-review-open'); await wait('.ln-review-item'); await pause(900)
    await click('.ln-inspector [aria-label="关闭右侧面板"]')
    await browser.wait('!' + q('.ln-inspector'))
    await preferences('05-phone'); await pushRows(); await end('05-phone-settings')
  })
  // A fresh document mounts the shell before settings imports its lazy styles, also at night.
  await open('night')
  await record(async () => {
    await profile('06-night'); await pause(1000)
    await settingsTour('06-night'); await end('06-night-memory')
  })

  const ffmpeg = (...args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd: tmp, stdio: 'inherit' })
  for (const clip of clips) {
    ffmpeg('-framerate', '10', '-start_number', '1', '-i', clip.prefix + '-%05d.png', '-an',
      '-vf', 'scale=960:600:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,pad=960:600:(ow-iw)/2:(oh-ih)/2:color=0x202126,setsar=1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-preset', 'veryfast', '-crf', '18', clip.prefix + '.mp4')
  }
  await writeFile(join(tmp, 'views.txt'), clips.map(c => "file '" + c.prefix + ".mp4'").join('\n') + '\n')
  ffmpeg('-f', 'concat', '-safe', '1', '-i', 'views.txt', '-c', 'copy', '-movflags', '+faststart', 'wave17.mp4')
  for (const rate of [10, 8, 6, 4]) {
    ffmpeg('-i', 'wave17.mp4', '-filter_complex',
      'fps=' + rate + ',split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer',
      '-loop', '0', 'wave17.gif')
    const bytes = (await stat(join(tmp, 'wave17.gif'))).size
    console.log('GIF: ' + rate + ' fps, ' + bytes + ' bytes')
    if (bytes <= 8_000_000) break
  }
  for (const file of ['wave17.mp4', 'wave17.gif']) await rename(join(tmp, file), join(out, file))
} finally {
  try { await browser?.close() } finally {
    try { if (server) await new Promise(done => server.httpServer.close(done)) }
    finally { await rm(tmp, { recursive: true, force: true, maxRetries: 3 }) }
  }
}
