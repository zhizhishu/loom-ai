/**
 * 通知设置验收（loom-native 设置页）。
 *
 * 本脚本只跑现状里仍然存在的 native 入口：从左下角个人菜单进入「设置 → 通知」，检查一个主开关
 * 加三个业务分区的 9 个原生开关（「任务」组在 Task capability 默认关闭时整组不画，所以先按现行
 * `preferences.tasks.set` 打开它，再按「任务状态开关自身默认关」核对）；在日夜两套原生主题下
 * 读取设置、截图并检查横向溢出；在窄屏（等效 520 CSS px）下制造一次真实的版本冲突保存，检查
 * 失败回滚、焦点/滚动保持和同一次重试；最后从 native rail 离开设置，确认回到会话列表。
 *
 * 未覆盖的旧 attention 场景（旧壳已被主线退役，native 应用没有这些 DOM，不能算作通过）：
 *  - 旧 Notification Center 的 `.notification-trigger` / `.notification-drawer` /
 *    `.notification-center-link` 已不存在，本脚本不再断言“中心隐藏”来冒充 native 覆盖；
 *  - heads-up：启动/重启不重放、关闭主开关后不弹、窗口失焦时延后、同一回合提到你在原地更新且
 *    不抢焦点、紧凑/减弱动画布局与截图；`.notification-heads-up*` 只剩在 legacy CSS 里；
 *  - Camp 完成标记、普通打开会话已读、Memory 往返、队员页/新对话焦点基线；`.camp-*`、
 *    `.unified-sidebar`、`.members-view`、`.timeline-scroll` 都属于旧壳。
 * 这些场景若仍要验收，需要针对 native LoomApp 的会话/提醒入口另写脚本，不能复用旧 fixture。
 */
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { packagedCorePath, stagedCorePath } from './lib/core-binary-paths.mjs'
import { appExecutablePath, resolvePackageGeneration } from './lib/package-generation.mjs'
import { hostSidecarTargetKey } from './lib/sidecar-targets.mjs'
import { coreDataDirectoryArguments } from './lib/runtime-camp-files-root.mjs'

const root = resolve(import.meta.dirname, '..')
// The default is the current packaged App. The program names of the App that is
// actually driven come from its generation (see packagedProgramPaths), so a
// pre-rename baseline App still starts when the caller passes it explicitly.
const appPath = resolve(appPathArgument() ?? join(root, 'dist', 'mac-arm64', 'LOOM.app'))
const checkPaths = process.argv.includes('--check-paths')
// `--check-paths` is static: it only answers path questions, so a non-desktop host
// may name the staged target to inspect instead of the missing host target.
const stagedTargetKey = checkPaths
  ? readArgument('--target-key') ?? hostTargetOrDesktopDefault()
  : hostSidecarTargetKey()
// The staged Core's program name follows this host generation and the target
// decides the suffix. An explicit `--generation` names the staged Core too, so a
// baseline driver never mixes a Rovai App with a LOOM fixture Core by accident.
const programGeneration = resolvePackageGeneration({
  requested: process.env.ROVAI_PACKAGE_GENERATION ?? readArgument('--generation'),
  inferredFrom: basename(appPath)
}).generation
const stagedCoreExecutable = stagedCorePath({
  repositoryRoot: root,
  targetKey: stagedTargetKey,
  generation: programGeneration
})
if (checkPaths) {
  // Static check: print the same paths a real launch would use and stop before
  // any fixture, App or Core process exists.
  const packaged = packagedProgramPaths()
  console.log(JSON.stringify({
    app: appPath,
    appExecutable: packaged.executable,
    core: packaged.core,
    stagedCore: stagedCoreExecutable,
    stagedTarget: stagedTargetKey,
    generation: packaged.generation
  }, null, 2))
  process.exit(0)
}
const fixtureRoot = process.env.ROVAI_NOTIFICATION_ACCEPT_FIXTURE_ROOT
  ?? await mkdtemp(join(tmpdir(), 'rovai-notification-ui-accept-'))
const dataDir = join(fixtureRoot, 'user-data')
const workspaceDir = join(fixtureRoot, 'workspace')
const outputDir = process.env.ROVAI_NOTIFICATION_ACCEPT_OUTPUT_DIR
  ?? await mkdtemp(join(tmpdir(), 'rovai-notification-ui-captures-'))
const databasePath = join(dataDir, 'rovai.sqlite')
const firstPort = Number(process.env.ROVAI_NOTIFICATION_ACCEPT_DEBUG_PORT ?? 9471)
// 原生窗口的日夜只认 `.ln-app[data-theme]`（native.css/product.css 的
// `.ln-app[data-theme=night]`）；它的唯一真实入口是偏好设置「外观 → 主题」的 ChoiceMenu。
const NATIVE_THEME_TRIGGER = '[aria-labelledby="settings-appearance"] .ln-choice'

await mkdir(dataDir, { recursive: true })
await mkdir(workspaceDir, { recursive: true })
await mkdir(outputDir, { recursive: true })
const UNCOVERED = [
  'old Notification Center trigger/drawer/center-link (retired legacy shell)',
  'heads-up replay suppression after launch or restart (legacy .notification-heads-up*)',
  'heads-up disabled by the primary switch (legacy .notification-heads-up*)',
  'heads-up deferred while the App is not attentive (legacy .notification-heads-up*)',
  'live same-turn mention updating one heads-up in place without stealing focus (legacy .notification-heads-up*)',
  'compact reduced-motion heads-up layout and capture (legacy .notification-heads-up*)',
  'Camp completion marker and ordinary Camp visibility acknowledgement (legacy .camp-*)',
  'Memory round trip and members/new-conversation focus baseline (legacy .unified-sidebar/.members-view)'
]

let dayApp = null
let compactApp = null
try {
  dayApp = await launchApp(firstPort, 1440, 920, false)
  await assertNoHorizontalOverflow(dayApp.cdp, 'Day launch')
  await enableTaskCapability(dayApp.cdp)
  await setTheme(dayApp.cdp, 'day')
  await openNotificationSettings(dayApp.cdp)
  await assertNotificationPreferences(dayApp.cdp)
  const settingsCapture = join(outputDir, 'notification-settings-day.png')
  await capture(dayApp.cdp, settingsCapture)
  await assertNoHorizontalOverflow(dayApp.cdp, 'Day notification settings')
  await setPrimaryHeadsUpPreference(dayApp.cdp, false)
  await setPrimaryHeadsUpPreference(dayApp.cdp, true)
  await assertStatusFilterCheckbox(dayApp.cdp)
  await assertNoHorizontalOverflow(dayApp.cdp, 'Day notification settings after toggles')

  await closeApp(dayApp)
  dayApp = null
  await wait(500)

  compactApp = await launchApp(firstPort + 1, 1040, 700, true)
  await enableTaskCapability(compactApp.cdp)
  await setTheme(compactApp.cdp, 'night')
  await openNotificationSettings(compactApp.cdp)
  await assertNotificationPreferences(compactApp.cdp)
  const compactSettingsCapture = join(outputDir, 'notification-settings-night-compact.png')
  await capture(compactApp.cdp, compactSettingsCapture)
  await assertNoHorizontalOverflow(compactApp.cdp, 'Night compact notification settings')
  await emulateDesktopZoom(compactApp.cdp, 1040, 700, 2)
  await assertNotificationPreferenceRecovery(compactApp.cdp)
  await assertNoHorizontalOverflow(compactApp.cdp, 'Night compact notification settings at 520px before zoom restore')
  await emulateDesktopZoom(compactApp.cdp, 1040, 700, 1)

  const leftSettings = await evaluate(compactApp.cdp, `(() => {
    // 原生设置页没有“返回”按钮：离开设置走左侧 rail 的「对话」（LoomApp 的 leaveSettings）。
    const button = document.querySelector('.ln-rail button[aria-label="对话"]')
    button?.click()
    return Boolean(button)
  })()`)
  assert(leftSettings, 'Could not leave the native settings page through the rail')
  await waitForExpression(compactApp.cdp, `(() => {
    return !document.querySelector('h2.ln-settings-section-title[id="settings-notifications-master"]')
      && Boolean(document.querySelector('.ln-app'))
  })()`)
  await waitForSelector(compactApp.cdp, '.ln-sidebar')

  console.log(JSON.stringify({
    // 退出码 0 只代表这些 native 设置断言通过；旧 attention 场景列在 uncovered 里，不能算整脚本通过。
    ok: true,
    complete: false,
    coverage: 'native-settings-only',
    app: basename(appPath),
    fixtureRoot,
    outputDir,
    verified: {
      packagedRendererToCoreIpc: true,
      nativeSettingsEntry: true,
      taskCapabilityEnabledThroughPreferences: true,
      nineNativeNotificationSwitches: true,
      nativePreferenceFailurePreservesFocusAndScroll: true,
      nativeStatusFilterCheckbox: true,
      headsUpPreferenceTogglesAndPersists: true,
      dayAndNightCompactNativeSettingsLayouts: true,
      nativeSettingsLeaveReturnsToConversationList: true,
      horizontalOverflow: false
    },
    uncovered: UNCOVERED,
    captures: {
      settings: settingsCapture,
      compactSettings: compactSettingsCapture
    }
  }, null, 2))
} finally {
  if (dayApp) await closeApp(dayApp)
  if (compactApp) await closeApp(compactApp)
}

async function assertNoHorizontalOverflow(cdp, label) {
  const state = await evaluate(cdp, `({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth
  })`)
  assert(state.scrollWidth <= state.innerWidth + 1,
    `${label} caused horizontal overflow: ${JSON.stringify(state)}`)
}

async function enableTaskCapability(cdp) {
  // NotificationSettings.tsx 的 `groups` 在 `tasks.enabled === false` 时整组隐藏「任务」；
  // 现行默认就是关闭（`preferences.tasks.get` 的 `enabled: false`）。先用真实的 preference
  // 写入打开，TaskCapabilityProvider 会通过 preferences.tasks_changed 重读；补一次 focus
  // 事件只走它已注册的 window 监听，不刷新页面、不写 sessionStorage。
  const current = await request(cdp, 'preferences.tasks.get')
  if (!current.enabled) {
    const enabled = await request(cdp, 'preferences.tasks.set', { enabled: true })
    assert(enabled.enabled === true,
      `Could not enable the Task capability for the notification settings: ${JSON.stringify(enabled)}`)
  }
  await evaluate(cdp, `window.dispatchEvent(new Event('focus'))`)
  await waitForExpression(cdp,
    `window.rovai.request('preferences.tasks.get').then((value) => value.enabled === true)`,
    15_000, true)
}

async function openNotificationSettings(cdp) {
  // `.ln-user-button` 是 Radix DropdownMenu.Trigger，只在 pointerdown/键盘事件里开合，
  // `element.click()` 打不开；账户菜单与「设置」项都走 accept-memory-ui.mjs:545-558 的真实指针。
  const settingsOpen = await evaluate(cdp, `Boolean(document.querySelector('.ln-settings-list'))`)
  if (!settingsOpen) {
    await waitForExpression(cdp, `!document.querySelector('.startup-loading-canvas')`)
    await clickWithPointer(cdp, `document.querySelector('.ln-user-button')`, 'the profile menu trigger')
    await waitForSelector(cdp, '.ln-profile-menu')
    await clickWithPointer(cdp, `[...document.querySelectorAll('.ln-profile-menu [role="menuitem"]')]
      .find((item) => item.querySelector('span')?.textContent === '设置')`, 'the Settings menu item')
    await waitForSelector(cdp, '.ln-settings-list')
  }
  // 分区条目是普通 button，onClick 足够。
  const section = await evaluate(cdp, `(() => {
    const item = [...document.querySelectorAll('.ln-settings-list .ln-settings-item')]
      .find((candidate) => candidate.textContent?.trim() === '通知')
    item?.click()
    return Boolean(item)
  })()`)
  assert(section, 'Notification Settings entry was unavailable')
  // SettingsSection 把 `id` 挂在 h2（section 只有 aria-labelledby），不能等 section[id=…]。
  await waitForSelector(cdp, 'h2.ln-settings-section-title[id="settings-notifications-master"]')
}

async function assertNotificationPreferences(cdp) {
  // 9 个开关 = 1 个主开关 + 会话 5 + 使命 2 + 任务 1（旧壳只有 5 个 input[role=switch]）。
  // 「任务」组只在 Task capability 打开后出现；enableTaskCapability 已写入真实偏好，
  // 这里再等它的分区标题出现，九开关断言才有完整前提。
  await waitForSelector(cdp, 'h2.ln-settings-section-title[id="notification-scenario-task"]')
  await waitForExpression(cdp,
    `document.querySelectorAll('.ln-settings-body .ln-toggle[role="switch"]').length === 9`)
  const state = await evaluate(cdp, `(() => {
    const switches = [...document.querySelectorAll('.ln-settings-body .ln-toggle[role="switch"]')]
    // 原语把分区 ID 挂在 h2（SettingsPrimitives 的 SettingsSection），section 只带
    // aria-labelledby；从组标题回去拿它的 section，而不是把标题 ID 当 section ID。
    const scenarios = [...document.querySelectorAll('h2.ln-settings-section-title[id^="notification-scenario-"]')]
      .map((heading) => heading.closest('section.ln-settings-section'))
      .filter(Boolean)
    const master = document.querySelector('h2.ln-settings-section-title[id="settings-notifications-master"]')
    const text = (element) => (element?.textContent ?? '').replace(/\\s+/g, ' ').trim()
    return {
      values: switches.map((control) => control.getAttribute('aria-checked')),
      names: switches.map((control) => control.getAttribute('aria-label')),
      scenarios: scenarios.map((section) => text(section.querySelector('.ln-settings-section-title'))),
      scenarioCounts: scenarios.map((section) => text(section.querySelector('.ln-settings-section-description'))),
      hasMasterSection: Boolean(master
        && master.closest('section.ln-settings-section')?.getAttribute('aria-labelledby') === 'settings-notifications-master'),
      hasSectionIdsOnSections: Boolean(document.querySelector(
        'section[id="settings-notifications-master"], section[id^="notification-scenario-"]')),
      hasLegacyMasterPanel: Boolean(document.querySelector('.notification-master-panel')),
      hasBoundarySection: Boolean(document.querySelector('.notification-boundary')),
      documentOverflow: document.documentElement.scrollWidth > window.innerWidth + 1
    }
  })()`)
  // 安装默认：主开关与会话/使命全开；任务状态默认关（`task_status_heads_up_enabled DEFAULT 0`）。
  assert(JSON.stringify(state.values) === JSON.stringify(
    ['true', 'true', 'true', 'true', 'true', 'true', 'true', 'true', 'false']),
  `Notification preferences did not keep their installed defaults: ${JSON.stringify(state.values)}`)
  assert(JSON.stringify(state.names) === JSON.stringify([
    '应用内提醒', '待审批', '提到你', '本轮完成', '单聊回复', '执行未完成', '使命需要你', '使命状态变更', '任务状态变更'
  ]), `Notification preference order or accessible names drifted: ${JSON.stringify(state.names)}`)
  assert(JSON.stringify(state.scenarios) === JSON.stringify(['会话', '使命', '任务'])
      && JSON.stringify(state.scenarioCounts) === JSON.stringify(['5 / 5 项已开启', '2 / 2 项已开启', '0 / 1 项已开启'])
      && state.hasMasterSection && !state.hasSectionIdsOnSections
      && !state.hasLegacyMasterPanel && !state.hasBoundarySection && !state.documentOverflow,
  `Notification preference hierarchy was incomplete: ${JSON.stringify(state)}`)
}

async function setPrimaryHeadsUpPreference(cdp, enabled) {
  const current = await evaluate(cdp,
    `document.querySelector('[data-notification-preference="headsUpEnabled"] button[role="switch"]')
      ?.getAttribute('aria-checked') === 'true'`)
  if (current !== enabled) {
    await evaluate(cdp,
      `document.querySelector('[data-notification-preference="headsUpEnabled"] button[role="switch"]')?.click()`)
  }
  await waitForExpression(cdp,
    `window.rovai.request('notifications.preference.get')
      .then((value) => value.headsUpEnabled === ${JSON.stringify(enabled)})`,
  15_000, true)
  await waitForExpression(cdp,
    `document.querySelector('[data-notification-preference="headsUpEnabled"] button[role="switch"]')
      ?.getAttribute('aria-checked') === ${JSON.stringify(String(enabled))}`)
  // 主开关自己的保存落地前，busy 只带 aria-disabled；不等它清掉，下一次反向点击会被
  // SettingSwitch 当作“同一次改动还在飞”丢掉，后面的状态筛选也仍被 savingKey 禁用。
  await waitForExpression(cdp,
    `document.querySelector('[data-notification-preference="headsUpEnabled"] button[role="switch"]')
      ?.getAttribute('aria-disabled') === null`)
  await waitForExpression(cdp, `(() => {
    const scenarios = [...document.querySelectorAll('h2.ln-settings-section-title[id^="notification-scenario-"]')]
      .map((heading) => heading.closest('section.ln-settings-section'))
      .filter(Boolean)
    const children = scenarios.flatMap((section) =>
      [...section.querySelectorAll('.ln-toggle[role="switch"]')])
    const counts = scenarios.map((section) =>
      section.querySelector('.ln-settings-section-description')?.textContent ?? '')
    return children.length === 8
      && children.every((control) => control.disabled === ${JSON.stringify(!enabled)})
      && counts.every((count) => count.includes(${JSON.stringify(enabled ? '已开启' : '已保留')}))
  })()`)
}

async function assertStatusFilterCheckbox(cdp) {
  // 状态清单是原生 checkbox：展开行内表，勾选一个默认未选中的状态，写入 Host 后再取消。
  const toggle = '[data-notification-preference="missionStatuses"]'
  const box = '[data-notification-preference="missionStatuses:in_progress"]'
  const opened = await evaluate(cdp, `(() => {
    const button = document.querySelector('${toggle}')
    if (!button || button.disabled) return false
    button.click()
    return true
  })()`)
  assert(opened, 'Could not open the mission status filter')
  await waitForSelector(cdp, box)
  assert(await evaluate(cdp, `document.querySelector('${box}')?.checked === false`),
    'Mission status fixture was not in its installed default state')
  await evaluate(cdp, `document.querySelector('${box}')?.click()`)
  await waitForExpression(cdp,
    `window.rovai.request('notifications.preference.get')
      .then((value) => value.missionStatuses.includes('in_progress'))`,
  15_000, true)
  await waitForExpression(cdp, `document.querySelector('${box}')?.getAttribute('aria-disabled') === null`)
  await evaluate(cdp, `document.querySelector('${box}')?.click()`)
  await waitForExpression(cdp,
    `window.rovai.request('notifications.preference.get')
      .then((value) => !value.missionStatuses.includes('in_progress'))`,
  15_000, true)
  await waitForExpression(cdp, `document.querySelector('${box}')?.getAttribute('aria-disabled') === null`)
  await evaluate(cdp, `document.querySelector('${toggle}')?.click()`)
  await waitForExpression(cdp, `!document.querySelector('${box}')`)
}

async function assertNotificationPreferenceRecovery(cdp) {
  const current = await request(cdp, 'notifications.preference.get')
  assert(current.approvalHeadsUpEnabled === true,
    `Approval heads-up preference was not available for recovery: ${JSON.stringify(current)}`)
  // 原生开关是 `button.ln-toggle[role=switch]`；`[data-notification-preference]` 钩子包着它，
  // 焦点/点击都落在里面的真实控件上（与 `notificationPreferenceControl()` 一致）。
  const control = '[data-notification-preference="approvalHeadsUpEnabled"] button[role="switch"]'
  const errorSelector = '.ln-settings-body .ln-settings-save-error'
  const baseline = await evaluate(cdp, `(() => {
    const panel = document.querySelector('.ln-settings-body')
    const input = document.querySelector('${control}')
    if (!panel || !input) return null
    panel.scrollTop = Math.min(48, Math.max(0, panel.scrollHeight - panel.clientHeight))
    input.focus({ preventScroll: true })
    return {
      scrollTop: panel.scrollTop,
      maxScroll: panel.scrollHeight - panel.clientHeight,
      focused: document.activeElement === input
    }
  })()`)
  assert(baseline?.focused && baseline.maxScroll > 0,
    `Could not establish preference focus and scroll baseline: ${JSON.stringify(baseline)}`)

  // Core 的 UpdateNotificationPreferenceCommand 是 12 个必填字段 + deny_unknown_fields：
  // 只带六个开关会被反序列化拒绝，构造不出真实的 CAS 冲突。整份照读到的快照提交。
  const externalUpdate = await request(cdp, 'notifications.preference.update', {
    commandId: crypto.randomUUID(),
    command: {
      expectedVersion: current.version,
      headsUpEnabled: current.headsUpEnabled,
      approvalHeadsUpEnabled: false,
      userMentionHeadsUpEnabled: current.userMentionHeadsUpEnabled,
      turnCompletedHeadsUpEnabled: current.turnCompletedHeadsUpEnabled,
      turnIncompleteHeadsUpEnabled: current.turnIncompleteHeadsUpEnabled,
      singleChatHeadsUpEnabled: current.singleChatHeadsUpEnabled,
      missionNeedsYouHeadsUpEnabled: current.missionNeedsYouHeadsUpEnabled,
      missionStatusHeadsUpEnabled: current.missionStatusHeadsUpEnabled,
      taskStatusHeadsUpEnabled: current.taskStatusHeadsUpEnabled,
      missionStatuses: current.missionStatuses,
      taskStatuses: current.taskStatuses
    }
  })
  assert(externalUpdate.status === 'applied',
    `Could not create a real preference version conflict: ${JSON.stringify(externalUpdate)}`)
  const conflictVersion = externalUpdate.payload?.version
  assert(Number.isSafeInteger(conflictVersion) && conflictVersion > current.version,
    `Conflict fixture did not produce a new CAS version: ${JSON.stringify(externalUpdate)}`)
  await evaluate(cdp, `document.querySelector('${control}')?.click()`)
  // 保存失败是 `SettingsSaveError` 的 `.ln-settings-save-error`（不是读错误的 FormMessage）；
  // 忙碌开关只带 `aria-disabled`，仍留在焦点环里。
  await waitForSelector(cdp, errorSelector)
  await waitForExpression(cdp,
    `document.querySelector('${control}')?.getAttribute('aria-disabled') === null`)
  // 焦点与滚动由 restoreControl 在 requestAnimationFrame 里恢复；等它真的落回原控件，
  // 再做快照，避免和下一帧赛跑。
  await waitForExpression(cdp, `(() => {
    const panel = document.querySelector('.ln-settings-body')
    const input = document.querySelector('${control}')
    return document.activeElement === input && Boolean(panel)
      && Math.abs(panel.scrollTop - ${baseline.scrollTop}) <= 1
  })()`)
  const failed = await evaluate(cdp, `(() => {
    const panel = document.querySelector('.ln-settings-body')
    const input = document.querySelector('${control}')
    return {
      checked: input?.getAttribute('aria-checked') === 'true',
      focused: document.activeElement === input,
      scrollTop: panel?.scrollTop,
      error: document.querySelector('${errorSelector}')?.textContent ?? ''
    }
  })()`)
  assert(failed.checked === false
      && failed.focused
      && Math.abs(failed.scrollTop - baseline.scrollTop) <= 1
      && failed.error.includes('其他窗口更新'),
  `Preference conflict lost focus, scroll, or authoritative state: ${JSON.stringify({ baseline, failed })}`)

  const retried = await evaluate(cdp, `(() => {
    const message = document.querySelector('${errorSelector}')
    const button = message?.querySelector('button.ln-action')
    if (!button || button.disabled) return false
    button.click()
    return true
  })()`)
  assert(retried, 'Could not retry the failed preference save')
  // 点重试后 `write` 立刻进入 saving，error 随之消失；而 approvalHeadsUpEnabled === false
  // 在外部写入成功时就已经成立。这两个条件在重试落地前都是真的，不能当成功证据。等这一次
  // 重试自己的 applied 回执：先看到「已保存」，再确认 Core 的 CAS 版本超过冲突时的版本。
  await waitForExpression(cdp,
    `document.querySelector('.ln-settings-value[role="status"]')?.textContent?.trim() === '已保存'`,
    15_000)
  const applied = await request(cdp, 'notifications.preference.get')
  assert(Number.isSafeInteger(applied.version) && applied.version > conflictVersion
      && applied.approvalHeadsUpEnabled === false,
  `Preference retry did not produce a new applied CAS version: ${JSON.stringify({ conflictVersion, applied })}`)
  assert(await evaluate(cdp, `!document.querySelector('${errorSelector}')`),
    'Preference retry left the save error visible')
  // 同一次失败保存的焦点/滚动恢复也在 rAF 里；先等恢复完成再取证据。
  await waitForExpression(cdp, `(() => {
    const panel = document.querySelector('.ln-settings-body')
    const input = document.querySelector('${control}')
    return document.activeElement === input && Boolean(panel)
      && Math.abs(panel.scrollTop - ${baseline.scrollTop}) <= 1
  })()`)
  const recovered = await evaluate(cdp, `(() => {
    const panel = document.querySelector('.ln-settings-body')
    const input = document.querySelector('${control}')
    return {
      checked: input?.getAttribute('aria-checked') === 'false',
      focused: document.activeElement === input,
      scrollTop: panel?.scrollTop
    }
  })()`)
  assert(recovered.checked
      && recovered.focused
      && Math.abs(recovered.scrollTop - baseline.scrollTop) <= 1,
  `Preference retry lost focus, scroll, or authoritative state: ${JSON.stringify({ baseline, recovered })}`)

  await evaluate(cdp, `document.querySelector('${control}')?.click()`)
  await waitForExpression(cdp,
    `window.rovai.request('notifications.preference.get')
      .then((value) => value.approvalHeadsUpEnabled === true)`,
  15_000, true)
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

/** 日夜证据必须落在原生窗口自己身上：
 * 1) legacy appearance port 只负责旧全局 `<html data-theme>` token，改不到 `.ln-app`；
 * 2) 原生窗口的 `.ln-app[data-theme]`（native.css/product.css 的 night 规则）只由设置页
 *    「偏好设置 → 外观 → 主题」的真实可见控件切换。Radix 菜单靠 pointerdown 开合，所以
 *    账户菜单、主题触发器、主题选项都走真实指针；等不到目标主题就直接失败，不拿日间证据
 *    冒充夜间。 */
async function setTheme(cdp, preference) {
  await evaluate(cdp, `window.rovai.appearance.setPreference(${JSON.stringify(preference)})`, true)
  const expectedTheme = preference === 'night' ? 'night' : 'day'
  await waitForExpression(cdp,
    `document.documentElement.dataset.theme === ${JSON.stringify(expectedTheme)}`)
  await switchNativeThemeThroughPreferences(cdp, expectedTheme)
  await waitForExpression(cdp,
    `document.querySelector('.ln-app')?.getAttribute('data-theme') === ${JSON.stringify(expectedTheme)}`,
    15_000)
}

/** 原生主题的真实 UI 切换：账户菜单 → 设置 → 偏好设置 → 外观 → 主题（ChoiceMenu）。 */
async function switchNativeThemeThroughPreferences(cdp, theme) {
  const optionLabel = theme === 'night' ? '深色' : '浅色'
  const settingsOpen = await evaluate(cdp, `Boolean(document.querySelector('.ln-settings-list'))`)
  if (!settingsOpen) {
    await waitForExpression(cdp, `!document.querySelector('.startup-loading-canvas')`)
    await clickWithPointer(cdp, `document.querySelector('.ln-user-button')`, 'the account menu trigger')
    await waitForSelector(cdp, '.ln-profile-menu')
    await clickWithPointer(cdp, `[...document.querySelectorAll('.ln-profile-menu [role="menuitem"]')]
      .find((item) => item.querySelector('span')?.textContent === '设置')`, 'the Settings menu item')
    await waitForSelector(cdp, '.ln-settings-list')
  }
  const navigated = await evaluate(cdp, `(() => {
    const item = [...document.querySelectorAll('.ln-settings-item')]
      .find((candidate) => candidate.textContent?.trim() === '偏好设置')
    if (!item || item.disabled) return false
    item.click()
    return true
  })()`)
  assert(navigated, 'Could not open the Preferences section for the native theme control')
  await waitForSelector(cdp, NATIVE_THEME_TRIGGER)
  await clickWithPointer(cdp, `document.querySelector(${JSON.stringify(NATIVE_THEME_TRIGGER)})`,
    'the appearance theme menu trigger')
  await waitForSelector(cdp, '.ln-choice-menu')
  await clickWithPointer(cdp, `[...document.querySelectorAll('.ln-choice-menu .ln-choice-item')]
    .find((item) => item.querySelector('strong')?.textContent?.trim() === ${JSON.stringify(optionLabel)})`,
    `the ${optionLabel} theme option`)
  try {
    await waitForExpression(cdp,
      `document.querySelector('.ln-app')?.getAttribute('data-theme') === ${JSON.stringify(theme)}`,
      15_000)
  } catch (error) {
    throw new Error(`The native theme control did not switch .ln-app[data-theme] to ${theme}: ${error.message}`)
  }
}

async function emulateDesktopZoom(cdp, physicalWidth, physicalHeight, zoomFactor) {
  const cssWidth = Math.round(physicalWidth / zoomFactor)
  const cssHeight = Math.round(physicalHeight / zoomFactor)
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: cssWidth,
    height: cssHeight,
    deviceScaleFactor: zoomFactor,
    mobile: false,
    screenWidth: physicalWidth,
    screenHeight: physicalHeight
  })
  await waitForExpression(cdp, `(() => {
    return window.innerWidth === ${cssWidth}
      && window.innerHeight === ${cssHeight}
      && Math.abs(window.devicePixelRatio - ${zoomFactor}) < 0.01
  })()`)
}

// The App image and the bundled Core are named by the generation of the App that
// was handed in; an App that is neither shipped spelling is refused instead of
// being read as the current package.
function packagedProgramPaths(generation = process.env.ROVAI_PACKAGE_GENERATION ?? readArgument('--generation')) {
  const resolved = resolvePackageGeneration({ requested: generation, inferredFrom: basename(appPath) })
  return {
    generation: resolved.generation,
    executable: appExecutablePath(appPath, { generation: resolved.generation }),
    core: packagedCorePath({ appPath, generation: resolved.generation })
  }
}

function readArgument(name) {
  const index = process.argv.indexOf(name)
  if (index === -1) return undefined
  return process.argv[index + 1]
}

// The positional App path is the first argument that is neither a flag nor a
// flag's value, so `--check-paths` and `--target-key <key>` may appear anywhere.
function appPathArgument() {
  const valued = new Set(['--target-key', '--generation'])
  for (let index = 2; index < process.argv.length; index += 1) {
    const argument = process.argv[index]
    if (valued.has(argument)) { index += 1; continue }
    if (argument.startsWith('--')) continue
    return argument
  }
  return undefined
}

// The staged tree of a desktop acceptance is a desktop target; a host without a
// sidecar target (Linux) inspects the same desktop default the App path names.
function hostTargetOrDesktopDefault() {
  try {
    return hostSidecarTargetKey()
  } catch {
    return process.platform === 'win32' ? 'windows-x64' : 'macos-arm64'
  }
}


async function enforceChineseInterface(cdp) {
  const snapshot = await evaluate(cdp,
    `window.rovai.generalPreferences.setInterfaceLanguagePreference('zh-CN')
      .then(() => window.rovai.generalPreferences.getInterfaceLanguage())`, true)
  assert(snapshot?.interfaceLanguagePreference === 'zh-CN' && snapshot.interfaceLanguage === 'zh-CN',
    `Could not pin the isolated interface language to zh-CN: ${JSON.stringify(snapshot)}`)
  await waitForExpression(cdp, `document.documentElement.lang === 'zh-CN'`, 15_000)
}

async function launchApp(port, width, height, reducedMotion) {
  const executable = packagedProgramPaths().executable
  const stderr = []
  const child = spawn(executable, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dataDir}`
  ], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, ROVAI_ALLOW_ISOLATED_INSTANCE: '1' }
  })
  child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
  let cdp = null
  try {
    const target = await waitForTarget(port, stderr)
    cdp = await connectCdp(target.webSocketDebuggerUrl)
    await cdp.send('Page.enable')
    await cdp.send('Page.bringToFront')
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true })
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
    await waitForSelector(cdp, '.ln-rail', 45_000)
    const health = await request(cdp, 'health.check')
    assert(await realpath(health.database.path) === await realpath(databasePath),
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

async function waitForExpression(cdp, expression, timeoutMs = 10_000, awaitPromise = false) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (await evaluate(cdp, expression, awaitPromise)) return
    await wait(100)
  }
  if (await evaluate(cdp, expression, awaitPromise)) return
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
  let closed = false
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
    closed = true
    for (const request of pending.values()) request.reject(new Error('CDP connection closed'))
    pending.clear()
  })
  return {
    send(method, params = {}) {
      return new Promise((resolveSend, rejectSend) => {
        if (closed || socket.readyState !== WebSocket.OPEN) {
          rejectSend(new Error('CDP connection is not open'))
          return
        }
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

function startCore(dataDirectory) {
  const child = spawn(stagedCoreExecutable, [
    ...coreDataDirectoryArguments(dataDirectory),
    '--skill-library-root',
    join(dataDirectory, 'managed-skill-library')
  ], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  child.stderr.pipe(process.stderr)
  const pending = new Map()
  let nextId = 1
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line)
    if (message.method) return
    const request = pending.get(message.id)
    if (!request) return
    clearTimeout(request.timer)
    pending.delete(message.id)
    if (message.error) request.reject(new Error(message.error.message))
    else request.resolve(message.result)
  })
  const request = (method, params = {}) => new Promise((resolveRequest, rejectRequest) => {
    const id = nextId++
    const timer = setTimeout(() => {
      pending.delete(id)
      rejectRequest(new Error(`Timed out waiting for ${method}`))
    }, 30_000)
    pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer })
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
  })
  const stop = async () => {
    if (child.killed || child.exitCode !== null) return
    child.stdin.end()
    await Promise.race([
      new Promise((resolveClose) => child.once('close', resolveClose)),
      wait(3_000)
    ])
    if (child.exitCode === null) child.kill('SIGTERM')
  }
  return { request, stop }
}

function sqliteTimestamp(modifier) {
  return modifier === 'now'
    ? "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')"
    : `strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ${sqlLiteral(modifier)})`
}

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

function runProcess(command, args) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout = []
    const stderr = []
    child.stdout.on('data', (chunk) => stdout.push(String(chunk)))
    child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
    child.once('error', rejectRun)
    child.once('close', (code, signal) => code === 0
      ? resolveRun(stdout.join(''))
      : rejectRun(new Error(`${command} exited with ${code ?? signal}: ${stderr.join('')}`)))
  })
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function wait(milliseconds) {
  return new Promise((resolveWait) => setTimeout(resolveWait, milliseconds))
}
