import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { seedCompletedOnboardingForAcceptance } from './lib/dev-desktop.mjs'
import {
  appExecutablePath,
  generationProductNames,
  packageGenerationFromName,
  resolvePackageGeneration
} from './lib/package-generation.mjs'
import { selectReleaseNotesLanguage } from '../apps/desktop/src/shared/release-notes-localization.ts'

const root = resolve(import.meta.dirname, '..')
const releaseMetadata = JSON.parse(await readFile(join(root, 'build', 'release-metadata.json'), 'utf8'))
const releaseVersion = releaseMetadata.version
const releaseNotes = await readFile(join(root, 'build', 'release-notes.md'), 'utf8')
// 关于页把发布日志交给 `SafeMarkdown` 渲染（AboutUpdatesSettings.tsx 的 ReleaseNotesBody →
// displayReleaseNotes → `<SafeMarkdown className="about-release-notes">`）：源码里的 `- ` 列表标记
// 变成 `<li>`、`**强调**` 变成 `<strong>`，两种标记字符都不会出现在渲染后的 textContent 里。
// 所以期望值必须先从同一份源码还原成“渲染后的纯文本”，再和 DOM 里的逐条比对；直接把原始
// Markdown 行拿去做 includes，首条就带着 `- **…**`，永远匹配不上。
const releaseNoteItems = renderedReleaseNoteItems(selectReleaseNotesLanguage(releaseNotes, 'zh-CN'))
// 原生主题控件在设置页「偏好设置 → 外观 → 主题」的 ChoiceMenu 里（分区 id `settings-appearance`）。
const NATIVE_THEME_TRIGGER = '[aria-labelledby="settings-appearance"] .ln-choice'
const appPath = resolve(process.argv[2] ?? join(root, 'dist', 'mac-arm64', 'LOOM.app'))
// The visible product name on the About page follows the package that is actually
// driven (the default above is the current LOOM build). The durable identity the
// updater keeps -- appId, Electron name/userData directory, release channel -- is
// not a generation fact and is never asserted through this value.
const packageGeneration = resolvePackageGeneration({
  requested: process.env.ROVAI_PACKAGE_GENERATION,
  inferredFrom: packageGenerationFromName(basename(appPath))
    ? basename(appPath)
    : undefined
})
const aboutProductNames = generationProductNames(packageGeneration.generation)
const fixtureRoot = process.env.ROVAI_APP_UPDATES_ACCEPT_FIXTURE_ROOT
  ?? await mkdtemp(join(tmpdir(), 'rovai-app-updates-ui-accept-'))
const dataDir = join(fixtureRoot, 'user-data')
const outputDir = process.env.ROVAI_APP_UPDATES_ACCEPT_OUTPUT_DIR
  ?? await mkdtemp(join(tmpdir(), 'rovai-app-updates-ui-captures-'))
const port = Number(process.env.ROVAI_APP_UPDATES_ACCEPT_DEBUG_PORT ?? 9521)

await mkdir(dataDir, { recursive: true })
await mkdir(outputDir, { recursive: true })
seedCompletedOnboardingForAcceptance(dataDir)

let isolatedApp = null
try {
  isolatedApp = await launchApp(1440, 920)
  await setTheme(isolatedApp.cdp, 'day')
  await openAboutUpdates(isolatedApp.cdp)
  await assertAboutUpdates(isolatedApp.cdp, 'day desktop', 'day')
  const dayCapture = join(outputDir, 'about-updates-idle-day-1440x920.png')
  await capture(isolatedApp.cdp, dayCapture)

  await isolatedApp.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1040,
    height: 700,
    deviceScaleFactor: 1,
    mobile: false
  })
  await isolatedApp.cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
  })
  await setTheme(isolatedApp.cdp, 'night')
  await assertAboutUpdates(isolatedApp.cdp, 'night compact', 'night')
  const nightCapture = join(outputDir, 'about-updates-idle-night-1040x700.png')
  await capture(isolatedApp.cdp, nightCapture)

  await isolatedApp.cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 720,
    height: 460,
    deviceScaleFactor: 1,
    mobile: false
  })
  await wait(100)
  await assertNoHorizontalOverflow(isolatedApp.cdp, '200% layout equivalent')

  console.log(JSON.stringify({
    ok: true,
    app: basename(appPath),
    fixtureRoot,
    outputDir,
    verified: {
      isolatedPackagedApplication: true,
      packagedVersion: releaseVersion,
      typedIdleUpdaterSnapshot: true,
      bundledCurrentRelease: true,
      bundledCurrentReleaseDate: true,
      duplicateReleaseTitleRemoved: true,
      productAndBundleName: aboutProductNames[0],
      packageGeneration: packageGeneration.generation,
      existingSettingsVisualWorld: true,
      noVerticalHeadingRules: true,
      automaticChecksDeterministicallyDisabled: true,
      typedReleaseAndPromptAxes: true,
      externalHandoffHiddenWithoutEligibleFailure: true,
      keyboardFocus: true,
      dayAndNightLayouts: true,
      compactReducedMotionLayout: true,
      twoHundredPercentLayout: true,
      horizontalOverflow: false
    },
    captures: { day: dayCapture, night: nightCapture }
  }, null, 2))
} finally {
  if (isolatedApp) await closeApp(isolatedApp)
}

async function openAboutUpdates(cdp) {
  // 设置页是 loom-native `SettingsPage`：轨道左下角个人按钮 → 菜单「设置」→ 分区「关于」。
  await openSettings(cdp)
  await selectSettingsSection(cdp, '关于', '.about-updates-settings')
  await waitForInstalledVersion(cdp)
}

/** 账户菜单是 Radix DropdownMenu，只在 pointerdown 开合：触发器和菜单项都必须走真实指针事件，
 *  `element.click()` 只派发 click，菜单永远打不开。整窗启动画布退场前会盖住轨道，先等它离开。 */
async function openSettings(cdp) {
  await waitForExpression(cdp, `!document.querySelector('.startup-loading-canvas')`)
  await clickWithPointer(cdp, `document.querySelector('.ln-user-button[aria-label="个人与连接设置"]')`,
    'the profile menu trigger that owns Settings')
  await waitForSelector(cdp, '.ln-profile-menu')
  await clickWithPointer(cdp, `[...document.querySelectorAll('.ln-profile-menu [role="menuitem"]')]
    .find((item) => item.textContent?.includes('设置'))`, 'the Settings menu item')
  await waitForSelector(cdp, '.ln-settings-list')
}

/** 分区条目是普通 button（不是 Radix 触发器），`.click()` 即可；点完等目标分区自己的根出现
 *  ——`SettingsPage` 一次只挂当前分区，所以根出现就等于已经切过去了。 */
async function selectSettingsSection(cdp, title, readySelector) {
  const selected = await evaluate(cdp, `(() => {
    const item = [...document.querySelectorAll('.ln-settings-list .ln-settings-item')]
      .find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(title)})
    if (!item || item.disabled) return false
    item.click()
    return true
  })()`)
  assert(selected, `Settings entry ${JSON.stringify(title)} was unavailable`)
  await waitForSelector(cdp, readySelector)
}

async function waitForInstalledVersion(cdp) {
  await waitForExpression(cdp,
    `document.querySelector('[data-installed-version]')?.textContent === ${JSON.stringify(`v${releaseVersion}`)}`)
}

async function assertAboutUpdates(cdp, context, theme) {
  const updaterSnapshot = await evaluate(cdp, 'window.rovai.appUpdates.get()', true)
  assert(updaterSnapshot?.currentVersion === releaseVersion
    && updaterSnapshot.currentRelease?.version === releaseVersion
    && updaterSnapshot.currentRelease.releaseDate === releaseMetadata.releaseDate
    && updaterSnapshot.currentRelease.releaseNotes === releaseNotes
    && updaterSnapshot.status === 'idle'
    && updaterSnapshot.availableRelease === null
    && updaterSnapshot.lastCheckSource === null
    && updaterSnapshot.lastSuccessfulCheckAt === null
    && updaterSnapshot.pendingPrompt === null,
    `${context} returned the wrong updater snapshot: ${JSON.stringify(updaterSnapshot)}`)

  const state = await evaluate(cdp, `(() => {
    const surface = document.querySelector('.about-updates-settings')
    // 主操作已换成原生 .ln-action.is-primary（旧 .about-update-actions > .primary-button 已不在）。
    const action = document.querySelector('.about-updates-settings .about-update-actions .ln-action.is-primary')
    const autoCheckRow = [...document.querySelectorAll('.about-updates-settings .ln-settings-row')]
      .find((row) => row.querySelector('.ln-settings-row-title')?.textContent === '自动检查更新')
    const pageTitles = [...document.querySelectorAll('.ln-settings-content > h1.ln-settings-title')]
    action?.focus()
    return {
      heading: pageTitles[0]?.textContent ?? '',
      pageTitles: pageTitles.length,
      legacyHeading: Boolean(document.querySelector('.about-updates-settings .settings-page-heading, .about-updates-settings .section-heading, .about-updates-settings h1')),
      description: autoCheckRow?.querySelector('.ln-settings-row-description')?.textContent ?? '',
      product: surface?.querySelector('.about-identity strong')?.textContent ?? '',
      version: surface?.querySelector('[data-installed-version]')?.textContent ?? '',
      action: action?.textContent?.trim() ?? '',
      actionTag: action?.tagName ?? '',
      actionFocused: document.activeElement === action,
      statusRole: surface?.querySelector('.about-update-status')?.getAttribute('role'),
      progressVisible: Boolean(surface?.querySelector('progress')),
      releaseVisible: Boolean(surface?.querySelector('.about-release-section')),
      releaseVersion: surface?.querySelector('.about-release-section')?.dataset.appUpdateReleaseVersion,
      releaseNotesText: surface?.querySelector('.about-release-notes')?.textContent ?? '',
      // 渲染后每一条更新日志是 <li>：逐条取纯文本，供脚本按同一份源码还原的期望行逐条比对。
      releaseNoteItems: [...(surface?.querySelectorAll('.about-release-notes li') ?? [])]
        .map((item) => item.textContent?.replace(/\\s+/gu, ' ').trim() ?? ''),
      releaseDate: surface?.querySelector('.about-release-header time')?.getAttribute('datetime') ?? '',
      releaseDateText: surface?.querySelector('.about-release-header time')?.textContent ?? '',
      // The bundled release heading is '# <releaseName>' and the page must not
      // repeat it as body copy. The expected heading comes from the live
      // snapshot, so a renamed or re-versioned release keeps being checked.
      repeatedReleaseTitle: [...(surface?.querySelectorAll('[data-markdown-heading]') ?? [])]
        .some((heading) => heading.getAttribute('data-markdown-heading')
          === ${JSON.stringify(updaterSnapshot.currentRelease.releaseName)}),
      fallbackVisible: Boolean(surface?.querySelector('.about-update-fallback')),
      globalPromptVisible: Boolean(document.querySelector('.app-update-prompt')),
      // 日夜证据落在原生窗口上：.ln-app[data-theme] 是 LoomApp 按设置页主题控件持有的真实主题，
      // documentElement[data-theme] 只是 legacy 外观通道；两者都要对上，不能拿一个冒充另一个。
      nativeTheme: document.querySelector('.ln-app')?.dataset.theme ?? null,
      documentTheme: document.documentElement.dataset.theme ?? null,
      forbiddenCopy: /校验 hash|等待当前任务|自动开始下载/.test(surface?.textContent ?? ''),
      documentOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      surfaceOverflow: surface ? surface.scrollWidth > surface.clientWidth + 1 : true
    }
  })()`)
  // 页面 h1 由 loom-native 设置页统一画（分区 id `about` 的标题是「关于」）；
  // 分区自己不再画 SettingsPageHeader，也不再有 `.section-heading` 旧壳。
  assert(state.heading === '关于' && state.pageTitles === 1 && !state.legacyHeading,
    `${context} omitted the shared settings page heading: ${JSON.stringify({ heading: state.heading, pageTitles: state.pageTitles, legacyHeading: state.legacyHeading })}`)
  assert(state.description === '自动检查新版本，下载与安装由你决定。',
    `${context} used the wrong description`)
  assert(aboutProductNames.includes(state.product) && state.version === `v${releaseVersion}`,
    `${context} used the wrong product/version: ${JSON.stringify(state)}`)
  assert(state.nativeTheme === theme && state.documentTheme === theme,
    `${context} rendered the wrong theme: ${JSON.stringify({ theme, nativeTheme: state.nativeTheme, documentTheme: state.documentTheme })}`)
  assert(state.action === '检查更新' && state.actionTag === 'BUTTON' && state.actionFocused,
    `${context} did not expose a keyboard-focusable check action`)
  assert(state.statusRole === 'status',
    `${context} omitted updater status evidence`)
  assert(state.releaseVisible && state.releaseVersion === releaseVersion
    && releaseNoteItems.length > 0
    && state.releaseNoteItems.length === releaseNoteItems.length
    && releaseNoteItems.every((item, index) => state.releaseNoteItems[index] === item)
    // 渲染过就绝不会在 textContent 里留下强调标记；留着说明日志被当纯文本贴出来了。
    && !state.releaseNotesText.includes('**')
    && state.releaseDate === releaseMetadata.releaseDate
    && state.releaseDateText === new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric', month: 'long', day: 'numeric'
    }).format(new Date(releaseMetadata.releaseDate))
    && !state.repeatedReleaseTitle,
    `${context} omitted or duplicated bundled release notes: ${JSON.stringify({ ...state, expected: releaseNoteItems })}`)
  assert(!state.progressVisible
    && !state.fallbackVisible
    && !state.globalPromptVisible
    && !state.forbiddenCopy,
  `${context} rendered prompt, progress, or fallback UI while idle`)
  assert(!state.documentOverflow && !state.surfaceOverflow,
    `${context} overflowed horizontally: ${JSON.stringify(state)}`)
}

async function assertNoHorizontalOverflow(cdp, context) {
  const state = await evaluate(cdp, `({
    documentOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    surfaceOverflow: (() => {
      const node = document.querySelector('.about-updates-settings')
      return node ? node.scrollWidth > node.clientWidth + 1 : true
    })()
  })`)
  assert(!state.documentOverflow && !state.surfaceOverflow,
    `${context} overflowed horizontally: ${JSON.stringify(state)}`)
}

/** 日夜切换走两条真实通道，缺一不可，谁失败都直接让验收失败：
 * 1) legacy appearance port：只负责旧全局主题 `<html data-theme>`（theme.css 的 `:root[data-theme]`）。
 * 2) 原生窗口的 `.ln-app[data-theme]`（LoomApp 自己按 sessionStorage 持有）只能由设置页
 *    「偏好设置 → 外观 → 主题」的真实可见控件切换：Radix 菜单靠 pointerdown 开合，所以触发器与
 *    选项都走真实指针事件，等不到目标主题就抛错，不兜底、不拿日间截图冒充夜间。
 * 切换后回到「关于」，让调用方继续在同一页取证。 */
async function setTheme(cdp, preference) {
  const expected = preference === 'night' ? 'night' : 'day'
  await evaluate(cdp, `window.rovai.appearance.setPreference(${JSON.stringify(preference)})`, true)
  await waitForExpression(cdp,
    `document.documentElement.dataset.theme === ${JSON.stringify(expected)}`)
  // 原生控件只在设置页里：第一次调用时设置页还没开，就从账户菜单进去。
  const settingsOpen = await evaluate(cdp, `Boolean(document.querySelector('.ln-settings-list'))`)
  if (!settingsOpen) await openSettings(cdp)
  await selectSettingsSection(cdp, '偏好设置', NATIVE_THEME_TRIGGER)
  await clickWithPointer(cdp, `document.querySelector(${JSON.stringify(NATIVE_THEME_TRIGGER)})`,
    'the appearance theme menu trigger')
  await waitForSelector(cdp, '.ln-choice-menu')
  const optionLabel = expected === 'night' ? '深色' : '浅色'
  await clickWithPointer(cdp, `[...document.querySelectorAll('.ln-choice-menu .ln-choice-item')]
    .find((item) => item.querySelector('strong')?.textContent?.trim() === ${JSON.stringify(optionLabel)})`,
    `the ${optionLabel} theme option`)
  try {
    await waitForExpression(cdp,
      `document.querySelector('.ln-app')?.dataset.theme === ${JSON.stringify(expected)}`)
  } catch (error) {
    throw new Error(`The native theme control did not switch .ln-app[data-theme] to ${expected}: ${error.message}`)
  }
  await selectSettingsSection(cdp, '关于', '.about-updates-settings')
  await waitForInstalledVersion(cdp)
}

/** 把一份语言副本里的列表项还原成 SafeMarkdown 渲染后的纯文本：去掉列表标记与强调/行内代码
 *  标记，并归并空白。渲染后的 textContent 里这些标记字符都不存在，所以两边必须这样对齐。 */
function renderedReleaseNoteItems(source) {
  return source.split('\n')
    .filter((line) => /^ {0,3}[-*+]\s+\S/u.test(line))
    .map((line) => line
      .replace(/^ {0,3}[-*+]\s+/u, '')
      .replace(/\*\*|__|`/gu, '')
      .replace(/\s+/gu, ' ')
      .trim())
}


async function enforceChineseInterface(cdp) {
  const snapshot = await evaluate(cdp,
    `window.rovai.generalPreferences.setInterfaceLanguagePreference('zh-CN')
      .then(() => window.rovai.generalPreferences.getInterfaceLanguage())`, true)
  assert(snapshot?.interfaceLanguagePreference === 'zh-CN' && snapshot.interfaceLanguage === 'zh-CN',
    `Could not pin the isolated interface language to zh-CN: ${JSON.stringify(snapshot)}`)
  await waitForExpression(cdp, `document.documentElement.lang === 'zh-CN'`, 15_000)
}

async function launchApp(width, height) {
  const executable = appExecutablePath(appPath, { generation: packageGeneration.generation })
  const stderr = []
  const child = spawn(executable, [
    '--no-sandbox',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dataDir}`
  ], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      ROVAI_ALLOW_ISOLATED_INSTANCE: '1',
      ROVAI_DISABLE_AUTO_UPDATE_CHECKS: '1'
    }
  })
  child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
  let cdp = null
  try {
    const target = await waitForTarget(stderr)
    cdp = await connectCdp(target.webSocketDebuggerUrl)
    await cdp.send('Page.enable')
    await cdp.send('Page.bringToFront')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false
    })
    await waitForExpression(cdp,
      `Boolean(window.rovai && document.querySelector('.ln-app'))`, 45_000)
    await enforceChineseInterface(cdp)
    // The bootstrap shell is visible before authoritative Core requests are admitted.
    await waitForExpression(cdp, `window.rovai.supervisor.getSnapshot().then(snapshot =>
      snapshot.fullCoreState === 'ready' && snapshot.capabilities.coreRequests)`, 45_000)
    const health = await evaluate(cdp, "window.rovai.request('health.check', {})", true)
    assert(await realpath(health.database.path) === await realpath(join(dataDir, 'rovai.sqlite')),
      `Isolated App opened the wrong database: ${JSON.stringify(health.database.path)}`)
    await waitForExpression(cdp, `!document.querySelector('.startup-loading-canvas')`, 45_000)
    return { cdp, child }
  } catch (error) {
    cdp?.close()
    await terminateChild(child)
    throw error
  }
}

async function closeApp(app) {
  try {
    await Promise.race([app.cdp.send('Browser.close'), wait(1_000)])
  } catch {
    // The isolated App may already have exited.
  }
  app.cdp.close()
  await terminateChild(app.child)
}

async function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    wait(15_000)
  ])
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    wait(3_000)
  ])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

async function capture(cdp, path) {
  await waitForExpression(cdp, `!document.querySelector('.page-zoom-indicator')`)
  const result = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: false,
    fromSurface: true
  })
  await writeFile(path, Buffer.from(result.result.data, 'base64'))
}

async function evaluate(cdp, expression, awaitPromise = false) {
  const response = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true
  })
  if (response.result?.exceptionDetails) {
    throw new Error(response.result.exceptionDetails.exception?.description
      ?? response.result.exceptionDetails.text
      ?? `Evaluation failed: ${expression}`)
  }
  return response.result?.result?.value
}

async function waitForSelector(cdp, selector, timeoutMs = 10_000) {
  await waitForExpression(cdp, `Boolean(document.querySelector(${JSON.stringify(selector)}))`, timeoutMs)
}

async function waitForExpression(cdp, expression, timeoutMs = 10_000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await evaluate(cdp, expression, true)) return
    await wait(100)
  }
  throw new Error(`Expression did not become true within ${timeoutMs}ms: ${expression}`)
}

async function waitForTarget(stderr) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < 20_000) {
    try {
      const targets = await fetch(`http://127.0.0.1:${port}/json`).then((response) => response.json())
      const target = targets.find((candidate) => candidate.type === 'page')
      if (target) return target
    } catch {
      // Electron is still starting.
    }
    await wait(150)
  }
  throw new Error(`Electron DevTools target did not appear. ${stderr.join('')}`)
}

async function connectCdp(url) {
  const socket = new WebSocket(url)
  const pending = new Map()
  let nextId = 1
  await new Promise((resolveOpen, rejectOpen) => {
    socket.addEventListener('open', resolveOpen, { once: true })
    socket.addEventListener('error', rejectOpen, { once: true })
  })
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (!message.id) return
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    if (message.error) request.reject(new Error(message.error.message))
    else request.resolve(message)
  })
  socket.addEventListener('close', () => {
    for (const request of pending.values()) request.reject(new Error('CDP connection closed'))
    pending.clear()
  })
  return {
    send(method, params = {}) {
      return new Promise((resolveSend, rejectSend) => {
        const id = nextId++
        pending.set(id, { resolve: resolveSend, reject: rejectSend })
        socket.send(JSON.stringify({ id, method, params }))
      })
    },
    close() {
      socket.close()
    }
  }
}

/** 真实指针点击：先移入再按下/抬起，Radix 菜单这类靠 pointerdown 开合的原生控件才会响应。 */
async function clickWithPointer(cdp, expression, description) {
  const point = await evaluate(cdp, `(() => {
    const node = ${expression}
    if (!node || node.disabled) return null
    const box = node.getBoundingClientRect()
    if (box.width <= 0 || box.height <= 0) return null
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  })()`)
  assert(point, `Could not find ${description}`)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function wait(milliseconds) {
  return new Promise((resolveWait) => setTimeout(resolveWait, milliseconds))
}
