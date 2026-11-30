import { access, chmod, mkdir, mkdtemp, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { seedCompletedOnboardingForAcceptance } from './lib/dev-desktop.mjs'
import { appExecutablePath, resolvePackageGeneration } from './lib/package-generation.mjs'

const root = resolve(import.meta.dirname, '..')
const appPath = resolve(process.argv[2] ?? join(root, 'dist', 'mac-arm64', 'LOOM.app'))
// The App binary is named by the generation of the App that was handed in: the
// current LOOM layout by default, and the pre-rename Rovai layout only when that
// App is passed explicitly.
const appGeneration = resolvePackageGeneration({ inferredFrom: basename(appPath) }).generation
const fixtureRoot = process.env.ROVAI_DIAGNOSTICS_ACCEPT_FIXTURE_ROOT
  ?? await mkdtemp(join(tmpdir(), 'rovai-diagnostics-ui-accept-'))
const outputDir = process.env.ROVAI_DIAGNOSTICS_ACCEPT_OUTPUT_DIR
  ?? await mkdtemp(join(tmpdir(), 'rovai-diagnostics-ui-captures-'))
const firstPort = Number(process.env.ROVAI_DIAGNOSTICS_ACCEPT_DEBUG_PORT ?? 9491)
// Keep the current qualified runtime catalog visible in complete results.
const expectedRuntimeCount = 15
const expectedCheckCount = 6 + expectedRuntimeCount
// 原生设置分区（loom-native `SettingsSection`）把 id 挂在分区标题 `<h2>` 上（`<section>` 只用
// `aria-labelledby` 引用同一个 id，标题就是 `#diagnostics-summary` 这类节点的真身）。所以“分区里的
// 行/按钮”必须先由标题回溯到 `.ln-settings-section` 再找；`#diagnostics-summary .ln-settings-row`
// 是在 h2 内部找行，永远为空。下面三个常量是同一段回溯表达式的唯一来源。
const sectionOf = (id) => `document.getElementById(${JSON.stringify(id)})?.closest('.ln-settings-section')`
const SUMMARY_SECTION = sectionOf('diagnostics-summary')
const ISSUES_SECTION = sectionOf('diagnostics-issues')
const RESULTS_SECTION = sectionOf('diagnostics-results')

await mkdir(outputDir, { recursive: true })

const desktopFixture = await createFixture('desktop', true)
const compactFixture = await createFixture('compact', false)
let desktopApp = null
let compactApp = null

try {
  desktopApp = await launchApp(firstPort, 1440, 920, false, desktopFixture)
  await setTheme(desktopApp.cdp, 'day')
  await openDiagnostics(desktopApp.cdp)
  await assertDiagnosticsReport(desktopApp.cdp, {
    attention: 1,
    unknown: 0,
    issueCount: 1,
    context: '1440 attention'
  })
  const desktopAttentionCapture = join(outputDir, 'diagnostics-attention-1440x920.png')
  await capture(desktopApp.cdp, desktopAttentionCapture)

  const beforeFullCheck = await mcpEvidence(desktopFixture.mcpPath)
  await clickSectionButton(desktopApp.cdp, 'diagnostics-summary', '.ln-settings-section-action button', '重新检查')
  await waitForExpression(desktopApp.cdp,
    `(${SUMMARY_SECTION})?.textContent?.includes('完整自检已完成') === true`)
  const afterFullCheck = await mcpEvidence(desktopFixture.mcpPath)
  assert(afterFullCheck.mode === 0o644,
    `Read-only full check changed MCP mode to ${afterFullCheck.mode.toString(8)}`)
  assert(afterFullCheck.content.equals(beforeFullCheck.content),
    'Read-only full check changed MCP JSON bytes')
  await assertDiagnosticsReport(desktopApp.cdp, {
    attention: 1,
    unknown: 0,
    issueCount: 1,
    context: '1440 after full check'
  })

  await selectFilter(desktopApp.cdp, '需要处理')
  await waitForExpression(desktopApp.cdp,
    `(${RESULTS_SECTION})?.querySelectorAll('.ln-settings-row').length === 1`)
  await selectFilter(desktopApp.cdp, '全部')
  await scrollResultsIntoView(desktopApp.cdp)
  const desktopResultsCapture = join(outputDir, 'diagnostics-results-1440x920.png')
  await capture(desktopApp.cdp, desktopResultsCapture)

  const exported = await request(desktopApp.cdp, 'diagnostics.export')
  assertV5Export(exported, desktopFixture)

  await scrollToTop(desktopApp.cdp)
  await clickSectionButton(desktopApp.cdp, 'diagnostics-issues', '.ln-settings-row button', '修复权限')
  await waitForExpression(desktopApp.cdp,
    `[...((${SUMMARY_SECTION})?.querySelectorAll('.ln-settings-row') ?? [])]
      .find((row) => row.querySelector('.ln-settings-row-title')?.textContent === '需要处理')
      ?.querySelector('.ln-settings-row-control')?.textContent?.trim() === '0'
      && (${SUMMARY_SECTION})?.textContent?.includes('MCP 权限已修复') === true`)
  const afterRepair = await mcpEvidence(desktopFixture.mcpPath)
  assert(afterRepair.mode === 0o600,
    `Explicit MCP repair left mode ${afterRepair.mode.toString(8)}`)
  assert(afterRepair.content.equals(beforeFullCheck.content),
    'Explicit MCP permission repair changed JSON bytes')
  await assertDiagnosticsReport(desktopApp.cdp, {
    attention: 0,
    unknown: 0,
    issueCount: 0,
    context: '1440 repaired success'
  })
  const desktopSuccessCapture = join(outputDir, 'diagnostics-success-1440x920.png')
  await capture(desktopApp.cdp, desktopSuccessCapture)

  await closeApp(desktopApp)
  desktopApp = null

  compactApp = await launchApp(firstPort + 1, 1040, 700, true, compactFixture)
  await setTheme(compactApp.cdp, 'day')
  await openDiagnostics(compactApp.cdp)
  await assertDiagnosticsReport(compactApp.cdp, {
    attention: 0,
    unknown: 0,
    issueCount: 0,
    context: '1040 clean'
  })
  assert(!(await exists(compactFixture.mcpPath)),
    'Opening Diagnostics initialized the missing MCP file')
  await clickSectionButton(compactApp.cdp, 'diagnostics-summary', '.ln-settings-section-action button', '重新检查')
  await waitForExpression(compactApp.cdp,
    `(${SUMMARY_SECTION})?.textContent?.includes('完整自检已完成') === true`)
  assert(!(await exists(compactFixture.mcpPath)),
    'Read-only full check initialized the missing MCP file')
  const compactCapture = join(outputDir, 'diagnostics-clean-1040x700.png')
  await capture(compactApp.cdp, compactCapture)
  await selectFilter(compactApp.cdp, '暂时无法确认')
  await waitForExpression(compactApp.cdp,
    `(${RESULTS_SECTION})?.querySelector('.ln-native-help')?.textContent?.includes('当前筛选条件下没有检查结果') === true`)
  await selectFilter(compactApp.cdp, '全部')
  await scrollResultsIntoView(compactApp.cdp)
  const compactResultsCapture = join(outputDir, 'diagnostics-results-1040x700.png')
  await capture(compactApp.cdp, compactResultsCapture)

  console.log(JSON.stringify({
    ok: true,
    app: basename(appPath),
    fixtureRoot,
    outputDir,
    verified: {
      packagedRendererToCoreDiagnostics: true,
      strictReadOnlyFullCheck: true,
      missingMcpRemainsMissing: true,
      explicitMcpPermissionRepairAndRecheck: true,
      repairPreservesMcpJsonBytes: true,
      qualifiedRuntimesVisibleWithoutUnusedIssues: true,
      attentionAndUnknownFilters: true,
      v5CentralRedactionAndNoV4: true,
      dayDesktopAndCompactReducedMotionLayouts: true,
      horizontalOverflow: false
    },
    captures: {
      desktopAttention: desktopAttentionCapture,
      desktopResults: desktopResultsCapture,
      desktopSuccess: desktopSuccessCapture,
      compact: compactCapture,
      compactResults: compactResultsCapture
    }
  }, null, 2))
} finally {
  if (desktopApp) await closeApp(desktopApp)
  if (compactApp) await closeApp(compactApp)
}

async function createFixture(name, withPermissionIssue) {
  const fixture = join(fixtureRoot, name)
  const dataDir = join(fixture, 'user-data')
  const homeDir = join(fixture, 'home')
  // Isolated Main pins MCP beside its own database, independently of HOME.
  const mcpDirectory = dataDir
  const mcpPath = join(mcpDirectory, 'mcp.json')
  await mkdir(dataDir, { recursive: true })
  await mkdir(homeDir, { recursive: true })
  seedCompletedOnboardingForAcceptance(dataDir)
  if (withPermissionIssue) {
    await mkdir(mcpDirectory, { recursive: true, mode: 0o700 })
    await writeFile(mcpPath, `${JSON.stringify({
      mcpServers: {},
      _rovai: { schemaVersion: 2, servers: {}, assignments: [] }
    }, null, 2)}\n`, { mode: 0o644 })
    await chmod(mcpPath, 0o644)
  }
  return { fixture, dataDir, homeDir, mcpPath }
}

async function assertDiagnosticsReport(cdp, expected) {
  // 原生化后没有 `.diagnostics-center` 根节点：摘要是第一个原生分区，每条检查是 `.ln-settings-row`，
  // 分组标题是 `.ln-panel-title`。分区 id 挂在标题 `h2#diagnostics-summary` 上，行与按钮是标题的
  // 兄弟节点，所以一切查找都从标题回溯到 `.ln-settings-section` 之后再往下找。
  //
  // 等真的报告行、不等骨架：SettingsLoading 的占位行也带 `.ln-settings-row`，只等它会在数据
  // 还没到时提前放行，让下面的计数读到 null。
  await waitForExpression(cdp,
    `Boolean((${SUMMARY_SECTION})?.querySelector('.ln-settings-row:not(.is-loading)')
      || (${SUMMARY_SECTION})?.querySelector('.ln-form-message.is-error'))`, 20_000)
  const state = await evaluate(cdp, `(() => {
    const summary = ${SUMMARY_SECTION}
    const issuesSection = ${ISSUES_SECTION}
    const resultsSection = ${RESULTS_SECTION}
    const rowsOf = (scope) => scope ? [...scope.querySelectorAll('.ln-settings-row')] : []
    const rowValue = (label) => rowsOf(summary)
      .find((candidate) => candidate.querySelector('.ln-settings-row-title')?.textContent === label)
      ?.querySelector('.ln-settings-row-control')?.textContent?.trim() ?? null
    // 行的分组看它前面最近一个 .ln-panel-title（反引号不能出现在这段注入脚本里，注释也不行）。
    const groupOf = (row) => {
      let node = row.previousElementSibling
      while (node && !node.classList.contains('ln-panel-title')) node = node.previousElementSibling
      return node?.querySelector('h3')?.textContent ?? ''
    }
    const issueRows = rowsOf(issuesSection)
      .filter((row) => row.querySelector('.ln-settings-row-title')?.textContent !== '当前没有需要处理的问题')
    const resultRows = rowsOf(resultsSection)
    // 路径泄漏断言必须扫用户真正看到的报告正文：三块分区的 textContent 合起来才是它。
    // 以前扫的是标题 h2 的父节点（只有标题和一句说明），报告里的绝对路径永远扫不到。
    const reportText = [summary, issuesSection, resultsSection]
      .map((section) => section?.textContent ?? '').join(' ')
    return {
      summary: Boolean(summary),
      attentionText: rowValue('需要处理'),
      unknownText: rowValue('暂时无法确认'),
      issues: issueRows.length,
      rows: resultRows.length,
      runtimes: resultRows.filter((row) => groupOf(row) === '智能体').length,
      prototypeSwitcher: document.body.textContent?.includes('交互稿状态切换器'),
      repairAll: document.body.textContent?.includes('修复全部'),
      documentOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      centerOverflow: (() => {
        const node = document.querySelector('.ln-settings-body')
        return node ? node.scrollWidth > node.clientWidth + 1 : true
      })(),
      // 正控：扫到的文本里必须真的有摘要与结果两块分区的标题，否则下面的泄漏断言等于没扫。
      reportScanned: reportText.includes('自检摘要') && reportText.includes('完整检查结果'),
      reportLeak: reportText.includes(${JSON.stringify(fixtureRoot)}),
      reportSample: reportText.replace(/\\s+/gu, ' ').trim().slice(0, 240)
    }
  })()`)
  assert(state.summary, `${expected.context} could not load diagnostics: ${JSON.stringify(state)}`)
  assert(state.attentionText === String(expected.attention)
    && state.unknownText === String(expected.unknown),
  `${expected.context} attention/unknown were ${state.attentionText}/${state.unknownText}`)
  assert(state.issues === expected.issueCount,
    `${expected.context} issue count was ${state.issues}`)
  assert(state.rows === expectedCheckCount && state.runtimes === expectedRuntimeCount,
    `${expected.context} did not render ${expectedCheckCount} checks / ${expectedRuntimeCount} Runtimes: ${JSON.stringify(state)}`)
  assert(!state.prototypeSwitcher && !state.repairAll,
    `${expected.context} rendered a prototype or repair-all control`)
  assert(!state.documentOverflow && !state.centerOverflow,
    `${expected.context} overflowed horizontally: ${JSON.stringify(state)}`)
  assert(state.reportScanned,
    `${expected.context} could not read the rendered diagnostics report: ${JSON.stringify(state.reportSample)}`)
  assert(!state.reportLeak,
    `${expected.context} rendered an absolute fixture path: ${JSON.stringify(state.reportSample)}`)
}

function assertV5Export(exported, fixture) {
  assert(exported?.format === 'rovai-diagnostics-v5',
    `Diagnostics export format was ${JSON.stringify(exported?.format)}`)
  assert(exported?.diagnostics?.schemaVersion === 1,
    'Diagnostics export omitted the typed report')
  assert(Array.isArray(exported?.diagnostics?.checks)
      && exported.diagnostics.checks.length === expectedCheckCount,
  'Diagnostics export did not contain all checks')
  const serialized = JSON.stringify(exported)
  assert(!serialized.includes('rovai-diagnostics-v4'), 'Diagnostics export retained v4')
  for (const path of [fixture.fixture, fixture.dataDir, fixture.homeDir, fixture.mcpPath]) {
    assert(!serialized.includes(path), `Diagnostics export leaked ${path}`)
  }
  const absoluteStrings = []
  visitStrings(exported, (value) => {
    if (value.startsWith('/')
        || value.startsWith('file://')
        || /^[A-Za-z]:[\\/]/.test(value)) absoluteStrings.push(value)
  })
  assert(absoluteStrings.length === 0,
    `Diagnostics export contained absolute paths: ${JSON.stringify(absoluteStrings)}`)
}

function visitStrings(value, visit) {
  if (typeof value === 'string') visit(value)
  else if (Array.isArray(value)) value.forEach((item) => visitStrings(item, visit))
  else if (value && typeof value === 'object') Object.values(value).forEach((item) => visitStrings(item, visit))
}

async function openDiagnostics(cdp) {
  // 设置页是 loom-native `SettingsPage`：左下角个人按钮 → 菜单「设置」→ 分区「数据与诊断」。
  // 账户菜单与菜单项都是 Radix 控件，只在 pointerdown 开合，所以这两处必须走真实指针事件；
  // `element.click()` 只会派发 click，菜单永远打不开。分区条目是普通 button，`.click()` 即可。
  // 整窗启动画布退场前会盖住轨道，先等它真正离开再点。
  await waitForExpression(cdp, `!document.querySelector('.startup-loading-canvas')`, 45_000)
  await clickWithPointer(cdp, `document.querySelector('.ln-user-button[aria-label="个人与连接设置"]')`,
    'the profile menu trigger that owns Settings')
  await waitForSelector(cdp, '.ln-profile-menu')
  await clickWithPointer(cdp, `[...document.querySelectorAll('.ln-profile-menu [role="menuitem"]')]
    .find((item) => item.textContent?.includes('设置'))`, 'the Settings menu item')
  await waitForSelector(cdp, '.ln-settings-list')
  const selected = await evaluate(cdp, `(() => {
    const item = [...document.querySelectorAll('.ln-settings-list .ln-settings-item')]
      .find((candidate) => candidate.textContent?.trim() === '数据与诊断')
    if (!item || item.disabled) return false
    item.click()
    return true
  })()`)
  assert(selected, 'Diagnostics Settings entry was unavailable')
  await waitForSelector(cdp, '#diagnostics-summary')
}

async function selectFilter(cdp, label) {
  await clickSectionButton(cdp, 'diagnostics-results', '.ln-segment-tabs button', label)
  await waitForExpression(cdp,
    `[...((${RESULTS_SECTION})?.querySelectorAll('.ln-segment-tabs button') ?? [])]
      .some((button) => button.textContent?.trim() === ${JSON.stringify(label)}
        && button.getAttribute('aria-pressed') === 'true')`)
}

async function scrollResultsIntoView(cdp) {
  await evaluate(cdp, `(${RESULTS_SECTION})?.scrollIntoView({ block: 'start' })`)
  await wait(100)
}

async function scrollToTop(cdp) {
  await evaluate(cdp, `document.querySelector('.ln-settings-body')?.scrollTo({ top: 0 })`)
  await wait(100)
}

async function mcpEvidence(path) {
  return {
    content: await readFile(path),
    mode: (await stat(path)).mode & 0o777
  }
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** 分区内的按钮：入参是挂在分区标题上的 id（不是 section 的选择器），先回溯到分区再找按钮。 */
async function clickSectionButton(cdp, sectionId, selector, label) {
  const clicked = await evaluate(cdp, `(() => {
    const section = ${sectionOf(sectionId)}
    const button = [...(section?.querySelectorAll(${JSON.stringify(selector)}) ?? [])]
      .find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(label)})
    if (!button || button.disabled) return false
    button.click()
    return true
  })()`)
  assert(clicked, `Could not click enabled button ${JSON.stringify(label)} within section ${sectionId}`)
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

async function request(cdp, method, params = {}) {
  return evaluate(cdp,
    `window.rovai.request(${JSON.stringify(method)}, ${JSON.stringify(params)})`, true)
}

async function setTheme(cdp, preference) {
  await evaluate(cdp, `window.rovai.appearance.setPreference(${JSON.stringify(preference)})`, true)
  const expectedTheme = preference === 'night' ? 'night' : 'day'
  await waitForExpression(cdp,
    `document.documentElement.dataset.theme === ${JSON.stringify(expectedTheme)}`)
}


async function enforceChineseInterface(cdp) {
  const snapshot = await evaluate(cdp,
    `window.rovai.generalPreferences.setInterfaceLanguagePreference('zh-CN')
      .then(() => window.rovai.generalPreferences.getInterfaceLanguage())`, true)
  assert(snapshot?.interfaceLanguagePreference === 'zh-CN' && snapshot.interfaceLanguage === 'zh-CN',
    `Could not pin the isolated interface language to zh-CN: ${JSON.stringify(snapshot)}`)
  await waitForExpression(cdp, `document.documentElement.lang === 'zh-CN'`, 15_000)
}

async function launchApp(port, width, height, reducedMotion, fixture) {
  const executable = appExecutablePath(appPath, { generation: appGeneration })
  const stderr = []
  const child = spawn(executable, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${fixture.dataDir}`
  ], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      HOME: fixture.homeDir,
      ROVAI_ALLOW_ISOLATED_INSTANCE: '1'
    }
  })
  child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
  let cdp = null
  try {
    const target = await waitForTarget(port, stderr)
    cdp = await connectCdp(target.webSocketDebuggerUrl)
    await cdp.send('Page.enable')
    await cdp.send('Page.bringToFront')
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false
    })
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{
        name: 'prefers-reduced-motion',
        value: reducedMotion ? 'reduce' : 'no-preference'
      }]
    })
    await waitForExpression(cdp,
      `Boolean(window.rovai && document.querySelector('.ln-app'))`, 45_000)
    await enforceChineseInterface(cdp)
    // The bootstrap shell is visible before authoritative Core requests are admitted.
    await waitForExpression(cdp, `window.rovai.supervisor.getSnapshot().then(snapshot =>
      snapshot.fullCoreState === 'ready' && snapshot.capabilities.coreRequests)`, 45_000)
    const health = await request(cdp, 'health.check')
    assert(await realpath(health.database.path) === await realpath(join(fixture.dataDir, 'rovai.sqlite')),
      `Isolated App opened the wrong database: ${JSON.stringify(health.database.path)}`)
    return { cdp, port, child }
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
  const startedAt = Date.now()
  while (Date.now() - startedAt < 5_000) {
    try {
      await fetch(`http://127.0.0.1:${app.port}/json`)
    } catch {
      await terminateChild(app.child)
      return
    }
    await wait(100)
  }
  await terminateChild(app.child)
  throw new Error(`Isolated packaged App did not close on debug port ${app.port}`)
}

async function terminateChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    wait(3_000)
  ])
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

async function capture(cdp, path) {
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
  if (await evaluate(cdp, expression, true)) return
  throw new Error(`Expression did not become true within ${timeoutMs}ms: ${expression}`)
}

async function waitForTarget(port, stderr) {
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
    const pendingRequest = pending.get(message.id)
    if (!pendingRequest) return
    pending.delete(message.id)
    if (message.error) pendingRequest.reject(new Error(message.error.message))
    else pendingRequest.resolve(message)
  })
  socket.addEventListener('close', () => {
    for (const pendingRequest of pending.values()) {
      pendingRequest.reject(new Error('CDP connection closed'))
    }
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

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function wait(milliseconds) {
  return new Promise((resolveWait) => setTimeout(resolveWait, milliseconds))
}
