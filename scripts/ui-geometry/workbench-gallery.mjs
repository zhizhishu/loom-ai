import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const views = [
  { key: 'desktop', width: 1440, height: 900, theme: 'day' },
  { key: 'mobile', width: 390, height: 844, theme: 'night' }
]
const stages = ['single-collapsed', 'single-expanded', 'foreground-ask', 'multi-collapsed', 'multi-expanded', 'quick-assistant', 'settings', 'engines', 'mcp', 'computers', 'reader', 'focus']

// Runtime.evaluate uses returnByValue. Keep the live React node in the page and send only a boolean.
export async function rememberGalleryEditor(browser) {
  const found = await browser.evaluate('!!(window.galleryEditor = document.querySelector(".ln-composer textarea"))')
  if (!found) throw Error('Gallery composer missing before navigation')
}

// Keep the original card node in the page; only a boolean crosses the CDP boundary.
export async function rememberGalleryArtifactCard(browser, selector) {
  const found = await browser.evaluate(`(() => {
    const card = document.querySelector(${JSON.stringify(selector)})
    if (!card) return false
    window.galleryArtifactCard = card
    return true
  })()`)
  if (!found) throw Error('Gallery artifact card missing before selection: ' + selector)
}

// Measure real focus restoration after the reader closes; page replies stay primitive.
export async function expectGalleryArtifactFocus(browser, selector, stage) {
  try {
    await browser.wait(`(() => {
      const card = window.galleryArtifactCard
      return Boolean(card && card.isConnected && card.matches(${JSON.stringify(selector)})
        && document.activeElement === card)
    })()`)
  } catch (error) {
    const detail = await browser.evaluate(`(() => {
      const active = document.activeElement
      const card = window.galleryArtifactCard
      const activeName = active ? active.localName + (active.getAttribute('data-testid') ? '[' + active.getAttribute('data-testid') + ']' : '') : 'none'
      const cardMatches = Boolean(card && card.matches(${JSON.stringify(selector)}))
      return 'active=' + activeName + '; cardConnected=' + Boolean(card && card.isConnected)
        + '; cardInDeliveredFiles=' + cardMatches + '; cardFocused=' + Boolean(card && document.activeElement === card)
    })()`).catch(() => 'focus detail unavailable')
    const reason = String(error?.message ?? error).split('\n')[0].slice(0, 240)
    const failure = Error('Reader close did not restore focus to the original artifact card at ' + stage + ': ' + detail + ' (' + reason + ')')
    failure.nextShot = stage
    throw failure
  }
}

/** Opt-in photo evidence from the already-launched acceptance browser and local fixture. */
export async function captureGallery(browser, origin, out) {
  const q = s => 'document.querySelector(' + JSON.stringify(s) + ')'
  const present = s => `(() => { const e = ${q(s)}; if (!e) return false; const r = e.getBoundingClientRect(); return e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && r.width > 0 && r.height > 0 })()`
  const waitPresent = s => browser.wait(present(s))
  const click = async s => {
    await waitPresent(s)
    const hit = await browser.evaluate(`(async () => {
      const e = ${q(s)}
      e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      const r = e.getBoundingClientRect()
      if (!e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || r.width <= 0 || r.height <= 0) return false
      if (r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) return false
      const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      return Boolean(top && e.contains(top))
    })()`)
    if (!hit) throw Error('Gallery target is clipped or covered: ' + s)
    await browser.click(q(s))
  }
  const ctrlShortcut = async (key, code, number) => {
    const common = { modifiers: 2, key: key.toLowerCase(), code, windowsVirtualKeyCode: number, nativeVirtualKeyCode: number }
    const text = key === ',' ? ',' : ''
    await browser.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...common })
    if (text) await browser.send('Input.dispatchKeyEvent', { type: 'char', ...common, text, unmodifiedText: text })
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common })
  }
  const settle = () => browser.evaluate(`(async () => {
    await document.fonts.ready
    let timer
    await Promise.race([
      Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))),
      new Promise(r => { timer = setTimeout(r, 1500) })
    ])
    clearTimeout(timer)
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    return true
  })()`)
  const shot = async (name, view, scenario, state) => {
    await settle()
    if (browser.errors.length) throw Error(browser.errors.join('\n'))
    if (await browser.evaluate('!!' + q('[data-slot="run-tools-error"]'))) throw Error('Gallery could not load tool records: ' + name)
    const file = name + '.png', path = join(out, file)
    await browser.capture(path)
    const data = await readFile(path)
    if (data.length <= 32 || !data.subarray(0, PNG.length).equals(PNG))
      throw Error('Gallery screenshot was not generated or is not a PNG: ' + path)
    const width = data.readUInt32BE(16), height = data.readUInt32BE(20)
    if (width !== view.width || height !== view.height)
      throw Error('Gallery PNG viewport mismatch for ' + file + ': ' + width + 'x' + height)
    const focus = await browser.evaluate(`(() => {
      const e = document.activeElement
      return e ? { tag: e.localName, testid: e.getAttribute('data-testid'), label: e.getAttribute('aria-label'), text: (e.textContent || '').trim().slice(0, 40), focusVisible: e.matches(':focus-visible') } : null
    })()`)
    return { file, sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length,
      width, height, theme: view.theme, scenario, state, focus }
  }
  const open = async (view, scenario) => {
    browser.errors.length = 0
    await browser.send('Emulation.setDeviceMetricsOverride', {
      width: view.width, height: view.height, deviceScaleFactor: 1, mobile: view.width <= 520
    })
    const [actualWidth, actualHeight] = await browser.evaluate('[innerWidth, innerHeight]')
    if (actualWidth !== view.width || actualHeight !== view.height)
      throw Error('Gallery viewport mismatch: ' + actualWidth + 'x' + actualHeight)
    const url = origin + '/gallery?' + new URLSearchParams({ scenario, theme: view.theme, id: view.key + '-' + scenario })
    await browser.send('Page.navigate', { url })
    await browser.wait('location.href === ' + JSON.stringify(url) + ' && window.galleryProbe === ' + JSON.stringify(scenario === 'multi-running' ? 'multi' : 'single'))
    await waitPresent('.ln-app[data-theme="' + view.theme + '"] [data-message-id="answer"]')
    await waitPresent('.ln-conversation')
    const liveText = scenario !== 'multi-running' ? '正在核对检查记录与表格列宽' : '我与审阅助手分头核对'
    await browser.wait(q('[data-message-id="answer"]') + '?.textContent.includes(' + JSON.stringify(liveText) + ')')
    if (browser.errors.length) throw Error(browser.errors.join('\n'))
  }
  const insert = async (selector, text) => {
    await click(selector)
    await browser.send('Input.insertText', { text })
    await browser.wait(q(selector) + '.value.includes(' + JSON.stringify(text) + ')')
    await browser.wait('document.activeElement === ' + q(selector))
  }
  const openSidebar = async () => {
    if (await browser.evaluate(present('.ln-sidebar'))) return false
    if (await browser.evaluate(present('.ln-chat-sidebar-toggle'))) await click('.ln-chat-sidebar-toggle')
    else await ctrlShortcut('b', 'KeyB', 66)
    await waitPresent('.ln-sidebar')
    return true
  }
  const restoreChat = async opened => {
    if (opened) await ctrlShortcut('b', 'KeyB', 66)
    await waitPresent('.ln-conversation')
  }
  const toggle = '[data-testid="run-progress-toggle"]'
  const shots = []
  try {
    for (const view of views) {
      await open(view, 'single-running')
      const opened = await openSidebar()
      const menu = '[data-testid="workspace-apps-toggle"]'
      if (await browser.evaluate(present(menu))) {
        await click(menu)
        await waitPresent('.ln-rail [data-icon="home"]')
        await browser.key('Escape')
        await browser.wait('!' + q('.ln-rail') + ' && document.activeElement === ' + q(menu))
      }
      await restoreChat(opened)
      await waitPresent(toggle)
      await browser.wait(q(toggle) + '?.closest(".ln-running-status")?.textContent.includes("正在处理") && ' + q(toggle) + '.getAttribute("aria-expanded") === "false"')
      await browser.wait('!' + q('.ln-run-list'))
      shots.push(await shot('gallery-' + view.key + '-single-collapsed', view, 'single-running',
        'single chat running; progress capsule collapsed; one active assistant'))

      await click(toggle)
      await browser.wait(q(toggle) + '.getAttribute("aria-expanded") === "true" && document.activeElement === ' + q(toggle))
      await browser.wait('document.querySelectorAll(".ln-run-list .ln-run-task").length === 1 && !' + q('[data-testid="foreground-ask"]'))
      await waitPresent('.ln-composer textarea')
      shots.push(await shot('gallery-' + view.key + '-single-expanded', view, 'single-running',
        'expanded progress leaves the ordinary draft editable'))

      await click('[data-testid="foreground-open"]')
      await waitPresent('[data-testid="foreground-ask"]')
      await waitPresent('[data-testid="foreground-ask-input"]')
      await browser.wait('!' + q('.ln-composer textarea') + ' && ' + q('[data-testid="foreground-mode-ask"]') + '.getAttribute("aria-pressed") === "true"')
      await browser.wait('document.activeElement === ' + q('[data-testid="foreground-ask-input"]'))

      await insert('[data-testid="foreground-ask-input"]', '现在进展到哪一步了？')
      await browser.wait(q('[data-testid="foreground-ask-submit"]') + '?.disabled === false')
      await click('[data-testid="foreground-ask-submit"]')
      await waitPresent('[data-testid="foreground-ask-answer"]')
      await browser.wait(q('[data-testid="foreground-ask-answer"]') + '.textContent.includes("尚未发现阻塞")')
      await browser.wait(q('[data-testid="foreground-ask-input"]') + '.value === "现在进展到哪一步了？"')
      shots.push(await shot('gallery-' + view.key + '-foreground-ask', view, 'single-running',
        'same composer slot: isolated answer and question visible without the main editor'))
      await click('[data-testid="foreground-close"]')
      await browser.wait('!' + q('[data-testid="foreground-ask"]') + ' && document.activeElement === ' + q('.ln-composer textarea'))

      await open(view, 'multi-running')
      await waitPresent(toggle)
      await browser.wait(q(toggle) + '.textContent.includes("2 位助手") && ' + q(toggle) + '.getAttribute("aria-expanded") === "false"')
      await browser.wait('!' + q('.ln-run-list'))
      shots.push(await shot('gallery-' + view.key + '-multi-collapsed', view, 'multi-running',
        'multi-assistant running; progress capsule collapsed'))

      await click(toggle)
      await browser.wait('document.querySelectorAll(".ln-run-list .ln-run-task").length === 2 && ' + q(toggle) + '.getAttribute("aria-expanded") === "true"')
      await browser.wait('[\"run-a\", \"run-b\"].every(id => ' + q('.ln-run-list') + '?.querySelector(\'[data-run-id="\' + id + \'"]\'))')
      await browser.wait('!' + q('[data-testid="foreground-ask"]'))
      shots.push(await shot('gallery-' + view.key + '-multi-expanded', view, 'multi-running',
        'multi-assistant running; capsule expanded with two assistant rows; no single-chat foreground ask'))

      await open(view, 'single-running')
      const quickDrawer = await openSidebar()
      const create = '[data-testid="sidebar-create-trigger"]'
      const quick = '[data-testid="quick-ask-trigger"]'
      const quickOpener = await browser.evaluate(present(create)) ? create : quick
      if (quickOpener === create) await click(create)
      await click(quick)
      await waitPresent('[data-testid="quick-ask-dialog"]')
      await browser.wait('document.activeElement === ' + q('[data-testid="quick-ask-dialog"] textarea'))
      await click('[data-testid="quick-ask-agent-select"]')
      await waitPresent('[data-testid="quick-ask-picker"]')
      await browser.wait(q('[data-testid="quick-ask-agent-select"]') + '.getAttribute("aria-expanded") === "true" && document.querySelectorAll("[data-testid=quick-ask-picker] [role=option]").length === 2')
      await click('[data-testid="quick-ask-picker"] [role="option"]:last-child')
      await browser.wait('!' + q('[data-testid="quick-ask-picker"]') + ' && ' + q('[data-testid="quick-ask-agent-select"]') + '.textContent.includes("审阅助手")')
      await browser.wait('document.activeElement === ' + q('[data-testid="quick-ask-dialog"] textarea'))
      await insert('[data-testid="quick-ask-dialog"] textarea', '请帮我整理今天的会议提纲。')
      await browser.wait(q('[data-testid="quick-ask-submit"]') + '.textContent.includes("审阅助手") && !' + q('[data-testid="quick-ask-submit"]') + '.disabled')
      shots.push(await shot('gallery-' + view.key + '-quick-assistant', view, 'single-running',
        'quick ask dialog open; assistant picker switched to reviewer; draft focused'))

      await click('[data-testid="quick-ask-close"]')
      await browser.wait('!' + q('[data-testid="quick-ask-dialog"]') + ' && document.activeElement === ' + q(quickOpener))
      await restoreChat(quickDrawer)
      const draft = '保留这份尚未发送的草稿'
      await insert('.ln-composer textarea', draft)
      await rememberGalleryEditor(browser)
      await browser.evaluate('localStorage.removeItem("loom.settings.section")')
      await ctrlShortcut(',', 'Comma', 188)
      await waitPresent('.ln-settings')
      await waitPresent('h1.ln-settings-title')
      await waitPresent('#notification-push-bark-server')
      const current = view.key === 'mobile' ? '.ln-settings-current-item[aria-current="page"]' : '.ln-settings-item.is-active[aria-current="page"]'
      await waitPresent(current)
      await browser.wait(q('h1.ln-settings-title') + '.textContent.trim() === "偏好设置" && ' + q(current) + '?.textContent.trim() === "偏好设置"')
      shots.push(await shot('gallery-' + view.key + '-settings', view, 'single-running',
        'settings opened by Ctrl+, shortcut; default preferences section active'))
      const section = async id => {
        if (view.key === 'mobile') {
          await click('.ln-settings-toggle')
          await waitPresent('.ln-settings-panel[data-open=true]')
          await settle()
        }
        const nav = '[data-settings-section="' + id + '"]'
        await click(nav)
        await browser.wait(q(nav) + '?.getAttribute("aria-current") === "page" && ' + q('.ln-settings-toggle') + '?.getAttribute("aria-expanded") === "false"')
      }
      await section('runtime')
      await browser.wait(q('[data-runtime="codex-cli"]') + '?.textContent.includes("需要登录") && ' + q('[data-runtime="deepseek-harness"]') + '?.textContent.includes("已发现 · 待检查")')
      if (await browser.evaluate('!!' + q('.ln-external-row .is-connected'))) throw Error('Unverified CLI reported as connected')
      shots.push(await shot('gallery-' + view.key + '-engines', view, 'single-running', 'read-only engine status and login required'))
      await section('connections')
      await settle()
      await click('[data-testid="plugins-mcp"]')
      await waitPresent('[data-testid="mcp-connection"]')
      const connection = '[data-testid="mcp-connection"][data-enabled="true"]'
      await waitPresent('[data-testid="mcp-connection"][data-enabled="false"]')
      await click(connection + ' summary')
      await waitPresent(connection + ' [data-mcp-detail][open] > .ln-native-resource-copy')
      if (await browser.evaluate('!!' + q('.ln-mcp-probe, [data-mcp-inbound], .ln-mcp-row-actions button'))) throw Error('Member offered owner-only MCP management')
      shots.push(await shot('gallery-' + view.key + '-mcp', view, 'single-running', 'member view of saved connection'))
      await section('devices')
      await waitPresent('[data-node-id="gallery-0"] [data-screen-capability="available"]')
      await waitPresent('[data-node-id="gallery-1"]')
      if (await browser.evaluate('!!' + q('[data-node-id="gallery-1"] [data-screen-capability="available"]'))) throw Error('Stale screen capability on offline computer')
      shots.push(await shot('gallery-' + view.key + '-computers', view, 'single-running', 'online and offline computer fixtures'))
      await click('[data-testid="settings-close"]')
      await browser.wait('!' + q('.ln-settings-surface') + ' && window.galleryEditor === ' + q('.ln-frame:not([inert]) .ln-composer textarea')
        + ' && document.activeElement === window.galleryEditor && window.galleryEditor.value.includes(' + JSON.stringify(draft) + ')')
      if (browser.errors.length) throw Error(browser.errors.join('\n'))

      await open(view, 'report')
      const card = '.ln-delivered-files .ln-artifact-card'
      const reader = '.ln-artifact-reader'
      await waitPresent(card)
      await insert('.ln-composer textarea', draft)
      await rememberGalleryEditor(browser)
      await rememberGalleryArtifactCard(browser, card)
      if (await browser.evaluate('!!' + q(reader))) throw Error('An artifact auto-opened before selection')
      await click(card)
      const where = view.key === 'desktop' ? '.ln-inspector > [data-docked="true"]' : '.ln-artifact-dialog'
      await waitPresent(where + ' .ln-artifact-text')
      await browser.wait(q(where + ' .ln-artifact-text') + '?.textContent.includes("交付前检查")')
      const recordReader = async stage => {
        await settle()
        const result = await browser.evaluate(`(() => {
          const readers = document.querySelectorAll('.ln-artifact-reader')
          if (readers.length !== 1 || !window.galleryEditor?.isConnected) return false
          const panel = readers[0]
          const r = panel.getBoundingClientRect(), chat = document.querySelector('.ln-conversation').getBoundingClientRect()
          if (panel.scrollWidth > panel.clientWidth + 1) return false
          if (r.left < -1 || r.right > innerWidth + 1 || r.top < -1 || r.bottom > innerHeight + 1) return false
          if (${JSON.stringify(stage)} === 'reader' && innerWidth > 800 && (chat.width < 480 || chat.right > r.left + 1)) return false
          window.galleryReader ??= panel
          return window.galleryReader === panel && panel.querySelector('.ln-artifact-text')?.textContent.includes('交付前检查')
        })()`)
        if (!result) throw Error('Reader lost selection or layout: ' + view.key + '-' + stage)
        shots.push(await shot('gallery-' + view.key + '-' + stage, view, 'report', stage === 'reader' ? 'selected archive' : 'expanded archive'))
      }
      await recordReader('reader')
      await click(reader + ' [aria-label="展开面板"]')
      await waitPresent(reader + '[data-expanded=true] [aria-label="还原面板"]')
      await recordReader('focus')
      await click(reader + ' [aria-label="还原面板"]')
      await waitPresent(reader + ':not([data-expanded]) [aria-label="展开面板"]')
      await click(reader + ' [data-testid="artifact-close"]')
      await browser.wait('!' + q(reader) + ' && window.galleryEditor === ' + q('.ln-composer textarea')
        + ' && window.galleryEditor.value.includes(' + JSON.stringify(draft) + ')')
      await expectGalleryArtifactFocus(browser, card, view.key + '-reader-close')
      if (browser.errors.length) throw Error(browser.errors.join('\n'))
    }
    const expected = views.flatMap(({ key }) => stages.map(stage => 'gallery-' + key + '-' + stage))
    const missing = expected.filter(name => !shots.some(entry => entry.file === name + '.png'))
    if (missing.length) throw Error('Gallery screenshots not generated: ' + missing.join(', '))
    return shots
  } catch (err) {
    // Protocol failures may be plain { code, message } objects, not Error instances.
    const next = err?.nextShot ?? views.flatMap(view => stages.map(stage => view.key + '-' + stage))[shots.length] ?? 'cleanup'
    const reason = err instanceof Error ? err : Error(String(err?.message ?? err))
    reason.gallery = shots
    reason.nextShot = next
    throw reason
  }
}
