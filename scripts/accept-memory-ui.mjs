import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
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
const dataDir = process.env.ROVAI_MEMORY_ACCEPT_DATA_DIR
  ?? await mkdtemp(join(tmpdir(), 'rovai-memory-ui-accept-'))
const outputDir = process.env.ROVAI_MEMORY_ACCEPT_OUTPUT_DIR
  ?? await mkdtemp(join(tmpdir(), 'rovai-memory-ui-captures-'))
const firstPort = Number(process.env.ROVAI_MEMORY_ACCEPT_DEBUG_PORT ?? 9441)
const initialBody = '实际验收：重要改动应提供明确验证结果。'
const revisedBody = '实际验收：重要改动应提供明确、可复现的验证结果。'
const forgottenBody = '实际验收临时项：完成后应被永久遗忘。'

// 当前记忆页的原生定位（MemoryLibrary.tsx：根 ln-memory-library；审核入口是 data 属性；
// 新增/审核都在「概览」SettingsSection 的 action 槽；反馈与页级错误是 FormMessage 的
// status/alert 两种角色；范围页签是 ln-segment-tabs 里的 [data-memory-scope]）。
const MEMORY_LIBRARY = '.ln-memory-library'
const MEMORY_OVERVIEW_ACTIONS = `${MEMORY_LIBRARY} [aria-labelledby="memory-overview"] .ln-settings-section-action button`
const MEMORY_REVIEW_ENTRY = '[data-memory-review-entry]'
const MEMORY_STATUS_MESSAGE = `${MEMORY_LIBRARY} .ln-form-message[role="status"]`
const MEMORY_ERROR_MESSAGE = `${MEMORY_LIBRARY} .ln-form-message[role="alert"]`
const MEMORY_SCOPE_TABS = `${MEMORY_LIBRARY} .ln-segment-tabs button[data-memory-scope]`
// 偏好设置「外观 → 主题」的原生 ChoiceMenu 触发器（SettingsPersonal 的 settings-appearance
// 分区）：原生窗口日夜的唯一真实入口——验收必须点这个可见控件，不改 DOM、不写 sessionStorage。
const NATIVE_THEME_TRIGGER = '[aria-labelledby="settings-appearance"] .ln-choice'

seedCompletedOnboardingForAcceptance(dataDir)
await mkdir(outputDir, { recursive: true })

let first = null
let second = null
let dayHeaderGeometry = null
let compactHeaderGeometry = null
const nativeTheme = { day: null, night: null }
try {
  first = await launchApp(firstPort, 1440, 920)
  nativeTheme.day = await setTheme(first.cdp, 'day')
  await assertNoMemoryOnboarding(first.cdp, 'Fresh database')
  await openMemory(first.cdp)
  dayHeaderGeometry = await assertMemoryPageHeaderGeometry(first.cdp, '1440×920 Memory')
  await assertMemoryPageContrast(first.cdp, 'day')
  await assertReviewDialogClose(first.cdp, 'day')
  await assertMemoryCreateForm(first.cdp, 'day')

  await createHearthMemory(first.cdp, initialBody)
  await chooseMemoryTab(first.cdp, '共同')
  await waitForText(first.cdp, '.ln-row-copy > strong', initialBody)
  await assertNoHorizontalOverflow(first.cdp, 'day Memory Library')

  await clickMemoryAction(first.cdp, initialBody, '修订')
  await waitForSelector(first.cdp, '.memory-editor-dialog textarea')
  await replaceTextarea(first.cdp, revisedBody)
  await clickButton(first.cdp, '.memory-editor-dialog button', '保存修订')
  await waitForText(first.cdp, '.ln-row-copy > strong', revisedBody)

  const revisedRecord = await request(first.cdp, 'memory.list')
  const durable = revisedRecord.memories.find((memory) => memory.currentBody === revisedBody)
  assert(durable?.revisions.length === 2, 'UI revision did not preserve two authoritative Revisions')
  assert(durable.scope === 'hearth' && durable.companionAgentId === null,
    'Shared creation must persist as Hearth memory, without a Companion owner')

  await openReviewSchedule(first.cdp, revisedBody)
  await assertReviewScheduleDialogContract(first.cdp, { hasReminder: false })
  const reviewDialogDayCapture = join(outputDir, 'memory-review-schedule-day.png')
  await wait(240)
  await capture(first.cdp, reviewDialogDayCapture)
  await pressKey(first.cdp, 'Escape', 'Escape')
  await waitForExpression(first.cdp, `!document.querySelector('.memory-review-schedule-dialog')`)
  await assertReviewScheduleFocusReturn(first.cdp)

  await openReviewSchedule(first.cdp, revisedBody)
  await selectReviewScheduleMode(first.cdp, 'custom')
  const pastSelection = await browserLocalDateTime(first.cdp, -1)
  await replaceReviewScheduleDateTime(first.cdp, pastSelection.local)
  await waitForExpression(first.cdp, `document.querySelector('#memory-review-schedule-time')
    ?.getAttribute('aria-invalid') === 'true'
    && [...document.querySelectorAll('.memory-review-schedule-dialog button')]
      .some((button) => button.textContent?.trim() === '保存设置' && button.disabled)`)
  assert(await hasText(first.cdp, '.memory-review-schedule-dialog', '请选择晚于当前时间'),
    'Review schedule dialog did not explain why a past local time is invalid')

  const firstCustomSelection = await browserLocalDateTime(first.cdp, 45)
  await replaceReviewScheduleDateTime(first.cdp, firstCustomSelection.local)
  await clickButton(first.cdp, '.memory-review-schedule-dialog button', '保存设置')
  await waitForExpression(first.cdp, `!document.querySelector('.memory-review-schedule-dialog')`)
  await waitForText(first.cdp, MEMORY_STATUS_MESSAGE, '下次复核已设置')
  let scheduledMemory = (await request(first.cdp, 'memory.list')).memories
    .find((memory) => memory.currentBody === revisedBody)
  assert(new Date(scheduledMemory?.reviewAfter ?? '').getTime() === new Date(firstCustomSelection.iso).getTime(),
    'Custom review schedule did not persist through packaged Core')

  await openReviewSchedule(first.cdp, revisedBody)
  await assertReviewScheduleDialogContract(first.cdp, { hasReminder: true })
  await waitForExpression(first.cdp, `document.querySelector('#memory-review-schedule-time')?.value
    === ${JSON.stringify(firstCustomSelection.local)}`)
  assert(await hasText(first.cdp, '.memory-review-schedule-dialog', '无需重复保存'),
    'Unchanged review schedule did not explain its disabled Save state')
  await pressKey(first.cdp, 'Escape', 'Escape')
  await waitForExpression(first.cdp, `!document.querySelector('.memory-review-schedule-dialog')`)

  await openReviewSchedule(first.cdp, revisedBody)
  await clickButton(first.cdp, '.memory-review-schedule-dialog button', '清除提醒')
  await waitForExpression(first.cdp, `!document.querySelector('.memory-review-schedule-dialog')`)
  await waitForText(first.cdp, MEMORY_STATUS_MESSAGE, '复核提醒已清除')
  scheduledMemory = (await request(first.cdp, 'memory.list')).memories
    .find((memory) => memory.currentBody === revisedBody)
  assert(scheduledMemory?.reviewAfter === null,
    'Clear review reminder did not submit reviewAfter: null')

  await openReviewSchedule(first.cdp, revisedBody)
  await selectReviewScheduleMode(first.cdp, 'custom')
  const rebasedSelection = await browserLocalDateTime(first.cdp, 60)
  const competingSelection = await browserLocalDateTime(first.cdp, 75)
  await replaceReviewScheduleDateTime(first.cdp, rebasedSelection.local)
  scheduledMemory = (await request(first.cdp, 'memory.list')).memories
    .find((memory) => memory.currentBody === revisedBody)
  await scheduleMemoryDirect(first.cdp, scheduledMemory, competingSelection.iso)
  await clickButton(first.cdp, '.memory-review-schedule-dialog button', '保存设置')
  await waitForExpression(first.cdp, `document.querySelector('.memory-review-schedule-alert')
    ?.textContent?.includes('版本已变化') === true`)
  assert(await evaluate(first.cdp, `document.querySelector('#memory-review-schedule-time')?.value
      === ${JSON.stringify(rebasedSelection.local)}
    && [...document.querySelectorAll('.memory-review-schedule-dialog button')]
      .some((button) => button.textContent?.trim() === '保存设置' && !button.disabled)`),
  'Version-conflict rebase did not preserve the selected value and enable an explicit retry')
  await wait(450)
  assert(await hasText(first.cdp, '.memory-review-schedule-alert', '版本已变化'),
    'Version-conflict guidance was not durable inside the dialog')
  await clickButton(first.cdp, '.memory-review-schedule-dialog button', '保存设置')
  await waitForExpression(first.cdp, `!document.querySelector('.memory-review-schedule-dialog')`)
  scheduledMemory = (await request(first.cdp, 'memory.list')).memories
    .find((memory) => memory.currentBody === revisedBody)
  assert(new Date(scheduledMemory?.reviewAfter ?? '').getTime() === new Date(rebasedSelection.iso).getTime(),
    'Rebased review schedule was not applied with the refreshed Memory version')

  await openReviewSchedule(first.cdp, revisedBody)
  const alreadyAppliedSelection = await browserLocalDateTime(first.cdp, 90)
  await replaceReviewScheduleDateTime(first.cdp, alreadyAppliedSelection.local)
  scheduledMemory = (await request(first.cdp, 'memory.list')).memories
    .find((memory) => memory.currentBody === revisedBody)
  await scheduleMemoryDirect(first.cdp, scheduledMemory, alreadyAppliedSelection.iso)
  await clickButton(first.cdp, '.memory-review-schedule-dialog button', '保存设置')
  await waitForExpression(first.cdp, `document.querySelector('.memory-review-schedule-alert')
    ?.textContent?.includes('已经是你选择的时间') === true`)
  assert(await evaluate(first.cdp, `[...document.querySelectorAll('.memory-review-schedule-dialog button')]
    .some((button) => button.textContent?.trim() === '保存设置' && button.disabled)`),
  'Already-applied conflict did not disable duplicate command submission')

  await setPageZoom(first.cdp, 200)
  await assertNoHorizontalOverflow(first.cdp, '200% review schedule dialog')
  const reviewDialogZoomCapture = join(outputDir, 'memory-review-schedule-200-percent.png')
  await capture(first.cdp, reviewDialogZoomCapture)
  await pressKey(first.cdp, 'Escape', 'Escape')
  await waitForExpression(first.cdp, `!document.querySelector('.memory-review-schedule-dialog')`)
  await assertReviewDialogClose(first.cdp, 'zoom-200')
  await assertMemoryCreateForm(first.cdp, 'zoom-200')
  await setPageZoom(first.cdp, 100)

  const dayCapture = join(outputDir, 'memory-day.png')
  await capture(first.cdp, dayCapture)

  await openReviewSchedule(first.cdp, revisedBody)
  await selectReviewScheduleMode(first.cdp, '30')
  scheduledMemory = (await request(first.cdp, 'memory.list')).memories
    .find((memory) => memory.currentBody === revisedBody)
  await retireMemoryDirect(first.cdp, scheduledMemory)
  await clickButton(first.cdp, '.memory-review-schedule-dialog button', '保存设置')
  await waitForExpression(first.cdp, `document.querySelector('.memory-review-schedule-alert')
    ?.textContent?.includes('已停止沿用') === true`)
  assert(await evaluate(first.cdp, `[...document.querySelectorAll('.memory-review-schedule-dialog button')]
    .some((button) => button.textContent?.trim() === '保存设置' && button.disabled)`),
  'Retired Memory conflict did not block review schedule submission')
  await clickButton(first.cdp, '.memory-review-schedule-dialog button', '取消')
  await waitForExpression(first.cdp, `!document.querySelector('.memory-review-schedule-dialog')`)
  await waitForText(first.cdp, '.ln-row-copy > strong', revisedBody)
  await clickMemoryAction(first.cdp, revisedBody, '重新沿用')
  await waitForText(first.cdp, '.ln-row-copy > strong', revisedBody)
  await chooseMemoryTab(first.cdp, '全部')
  await chooseMemoryTab(first.cdp, '共同')
  await waitForText(first.cdp, '.ln-row-copy > strong', revisedBody)

  scheduledMemory = (await request(first.cdp, 'memory.list')).memories
    .find((memory) => memory.currentBody === revisedBody)
  const dueSelection = await browserLocalDateTime(first.cdp, -1)
  await scheduleMemoryDirect(first.cdp, scheduledMemory, dueSelection.iso)

  await createHearthMemory(first.cdp, forgottenBody)
  await waitForText(first.cdp, '.ln-row-copy > strong', forgottenBody)
  await clickMemoryAction(first.cdp, forgottenBody, '永久遗忘')
  await waitForSelector(first.cdp, '.memory-confirm-dialog')
  assert((await hasText(first.cdp, '.memory-confirm-dialog', '无法恢复'))
      || (await hasText(first.cdp, '.memory-confirm-dialog', '不可撤销')),
    'Forget confirmation did not communicate irreversibility')
  await clickButton(first.cdp, '.memory-confirm-dialog button', '永久遗忘')
  await waitForTextToDisappear(first.cdp, '.ln-row-copy > strong', forgottenBody)
  const forgottenRecord = (await request(first.cdp, 'memory.list')).memories
    .find((memory) => memory.lifecycle === 'forgotten')
  assert(forgottenRecord?.currentBody === null
      && forgottenRecord.revisions.every((revision) => revision.body === null),
  'UI forget left readable Revision text in SQLite reads')

  await closeApp(first)
  first = null
  await wait(750)

  second = await launchApp(firstPort + 1, 1040, 700)
  await assertNoMemoryOnboarding(second.cdp, 'Restarted database')
  await setTheme(second.cdp, 'night')
  nativeTheme.night = await evaluate(second.cdp, `document.querySelector('.ln-app')?.dataset.theme ?? null`)
  await openMemory(second.cdp)
  compactHeaderGeometry = await assertMemoryPageHeaderGeometry(second.cdp, '1040×700 Memory')
  await assertMemoryPageContrast(second.cdp, 'night')
  await assertReviewDialogClose(second.cdp, 'night-compact')
  await assertMemoryCreateForm(second.cdp, 'night-compact')
  const restartedLibrary = await request(second.cdp, 'memory.list')
  const restartedMemory = restartedLibrary.memories.find((memory) => memory.currentBody === revisedBody)
  assert(restartedMemory?.lifecycle === 'active' && restartedMemory.reviewDue === true,
    'Packaged Core did not return the active Memory after App restart')
  await chooseMemoryTab(second.cdp, '共同')
  await waitForText(second.cdp, '.ln-row-copy > strong', revisedBody)
  await chooseMemoryTab(second.cdp, '全部')
  await chooseMemoryTab(second.cdp, '共同')
  await waitForText(second.cdp, '.ln-row-copy > strong', revisedBody)
  await openReviewSchedule(second.cdp, revisedBody)
  await assertReviewScheduleDialogContract(second.cdp, { hasReminder: true })
  const reviewDialogNightCapture = join(outputDir, 'memory-review-schedule-night.png')
  await wait(240)
  await capture(second.cdp, reviewDialogNightCapture)
  await pressKey(second.cdp, 'Escape', 'Escape')
  await waitForExpression(second.cdp, `!document.querySelector('.memory-review-schedule-dialog')`)
  assert(!(await hasText(second.cdp, 'body', forgottenBody)),
    'Forgotten Memory body returned after packaged App restart')
  await assertNoHorizontalOverflow(second.cdp, 'compact night Memory Library')
  const nightCapture = join(outputDir, 'memory-night-compact.png')
  await capture(second.cdp, nightCapture)

  console.log(JSON.stringify({
    ok: true,
    app: basename(appPath),
    dataDir,
    outputDir,
    verified: {
      packagedRendererToCoreIpc: true,
      noStartupMemorySettingsDialog: true,
      firstClassLongTermMemoryNavigation: true,
      freshDatabaseAgentWritesDefaultOn: true,
      restartedDatabaseAgentWritesDefaultOn: true,
      createReviseRevisionHistory: true,
      retireReactivate: true,
      irreversibleForget: true,
      reviewScheduleDialog: true,
      reviewScheduleDefaultAndCustomPersistence: true,
      reviewScheduleClearNull: true,
      reviewScheduleValidationAndUnchangedState: true,
      reviewScheduleConflictRebase: true,
      reviewScheduleAlreadyAppliedConflict: true,
      reviewScheduleRetiredConflict: true,
      reviewScheduleKeyboardFocusAndEscape: true,
      reviewScheduleDueMemoryRemainsActive: true,
      reviewScheduleAtTwoHundredPercentZoom: true,
      sqliteIsTheOnlyMemoryAuthority: true,
      restartPersistence: true,
      dayAndNightLayouts: true,
      memoryListTrack172px: true,
      dayNightContrast: true,
      reviewDialogFocusReturn: true,
      sharedWindowDragStripAndClickableHeaderActions: true,
      horizontalOverflow: false
    },
    headerGeometry: {
      day: dayHeaderGeometry,
      compact: compactHeaderGeometry
    },
    nativeTheme,
    captures: {
      day: dayCapture,
      compactNight: nightCapture,
      reviewDialogDay: reviewDialogDayCapture,
      reviewDialogNight: reviewDialogNightCapture,
      reviewDialogZoom200: reviewDialogZoomCapture
    }
  }, null, 2))
} finally {
  if (first) await closeApp(first)
  if (second) await closeApp(second)
}

async function assertReviewDialogClose(cdp, label) {
  await evaluate(cdp, `document.querySelector(${JSON.stringify(MEMORY_REVIEW_ENTRY)}).click()`)
  await waitForSelector(cdp, '.memory-review-dialog')
  const state = await evaluate(cdp, `(() => {
    const drawer = document.querySelector('.memory-review-dialog');
    const overlay = document.querySelector('.memory-review-overlay');
    const close = drawer.querySelector('button[aria-label="关闭共同记忆审核"]');
    const r = close.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2,
      inViewport: r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
      hit: close.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
      drawerRegion: getComputedStyle(drawer).getPropertyValue('-webkit-app-region'),
      overlayRegion: getComputedStyle(overlay).getPropertyValue('-webkit-app-region') };
  })()`)
  assert(state.inViewport && state.hit && state.drawerRegion === 'no-drag' && state.overlayRegion === 'no-drag',
    `${label}: review close is obscured or overlaps a native drag region: ${JSON.stringify(state)}`)
  await capture(cdp, join(outputDir, `memory-review-close-${label}.png`))
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: state.x, y: state.y, button: 'left', clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: state.x, y: state.y, button: 'left', clickCount: 1 })
  await waitForExpression(cdp, `!document.querySelector('.memory-review-dialog')`)
  await assertMemoryReviewEntryFocus(cdp, `${label}: after close button`)
  await evaluate(cdp, `document.querySelector(${JSON.stringify(MEMORY_REVIEW_ENTRY)}).click()`)
  await waitForSelector(cdp, '.memory-review-dialog')
  await pressKey(cdp, 'Escape', 'Escape')
  await waitForExpression(cdp, `!document.querySelector('.memory-review-dialog')`)
  await assertMemoryReviewEntryFocus(cdp, `${label}: after Escape`)
}

/** 关闭共同记忆审核后，焦点必须回到打开它的入口，而不是落在 body 或已卸载的对话框里。 */
async function assertMemoryReviewEntryFocus(cdp, context) {
  try {
    await waitForExpression(cdp,
      `document.activeElement?.matches(${JSON.stringify(MEMORY_REVIEW_ENTRY)}) === true`)
  } catch {
    const state = await evaluate(cdp, `({
      activeTag: document.activeElement?.tagName ?? null,
      activeText: document.activeElement?.textContent?.trim() ?? null,
      activeClass: document.activeElement?.className ?? null,
      entryConnected: Boolean(document.querySelector(${JSON.stringify(MEMORY_REVIEW_ENTRY)}))
    })`)
    throw new Error(`${context}: focus did not return to the Memory review entry: ${JSON.stringify(state)}`)
  }
}

async function assertMemoryCreateForm(cdp, label) {
  await clickButton(cdp, MEMORY_OVERVIEW_ACTIONS, '新增')
  await waitForSelector(cdp, '.memory-choice-trigger')
  const form = await evaluate(cdp, `(() => {
    const labels = [...document.querySelectorAll('.memory-choice-field > label,.memory-body-field > label,.memory-body-field > span')];
    const controls = [...document.querySelectorAll('.memory-choice-trigger')];
    const r = controls[0].getBoundingClientRect();
    return { labels: labels.map(e => { const s = getComputedStyle(e); return [s.fontSize,s.fontWeight,s.lineHeight].join('/'); }),
      heights: controls.map(e => e.getBoundingClientRect().height),
      aligned: Math.abs(r.y-controls[1].getBoundingClientRect().y) < 1,
      x: r.x+r.width/2, y: r.y+r.height/2 };
  })()`)
  assert(form.labels.length === 4 && form.labels.every(value => value === '12px/400/20px')
    && form.heights.every(height => Math.abs(height-40) < 0.5) && form.aligned,
  `${label}: create form labels or controls are misaligned: ${JSON.stringify(form)}`)
  await capture(cdp, join(outputDir, `memory-create-form-${label}.png`))
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: form.x, y: form.y, button: 'left', clickCount: 1 })
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: form.x, y: form.y, button: 'left', clickCount: 1 })
  await waitForSelector(cdp, '.memory-choice-menu')
  const menuVisible = await evaluate(cdp, `(() => {
    const menu = document.querySelector('.memory-choice-menu'), r = menu.getBoundingClientRect();
    return r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight
      && menu.querySelector('[aria-checked="true"]')?.textContent === '共同记忆';
  })()`)
  assert(menuVisible, `${label}: scope menu is clipped or lost its selected value`)
  await capture(cdp, join(outputDir, `memory-create-menu-${label}.png`))
  await pressKey(cdp, 'Escape', 'Escape')
  await waitForExpression(cdp, `!document.querySelector('.memory-choice-menu') && Boolean(document.querySelector('.memory-editor-dialog'))`)
  await clickButton(cdp, '.memory-editor-dialog button', '取消')
  await waitForExpression(cdp, `!document.querySelector('.memory-editor-dialog')`)
}

async function openReviewSchedule(cdp, body) {
  await clickMemoryAction(cdp, body, '设置下次复核')
  await waitForSelector(cdp, '.memory-review-schedule-dialog')
  await waitForExpression(cdp, `document.querySelector('.memory-review-schedule-dialog [role="radio"][aria-checked="true"]')
    === document.activeElement`)
}

async function assertReviewScheduleDialogContract(cdp, { hasReminder }) {
  const state = await evaluate(cdp, `(() => {
    const dialog = document.querySelector('.memory-review-schedule-dialog')
    const selected = dialog?.querySelector('[role="radio"][aria-checked="true"]')
    const clear = [...(dialog?.querySelectorAll('button') ?? [])]
      .find((button) => button.textContent?.trim() === '清除提醒')
    const save = [...(dialog?.querySelectorAll('button') ?? [])]
      .find((button) => button.textContent?.trim() === '保存设置')
    return {
      text: dialog?.textContent ?? '',
      selectedMode: selected?.getAttribute('data-review-schedule-mode') ?? null,
      selectedFocused: selected === document.activeElement,
      customValue: dialog?.querySelector('#memory-review-schedule-time')?.value ?? null,
      clearVisible: Boolean(clear),
      saveDisabled: save?.disabled ?? null,
      hasKicker: Boolean(dialog?.querySelector('.app-dialog-kicker')),
      hasInvalidCurrentBlock: Boolean(dialog?.querySelector('.memory-review-current'))
    }
  })()`)
  assert(state.text.includes('设置下次复核')
      && state.text.includes('到期后仍会继续沿用')
      && state.text.includes('不会修改记忆正文、沿用状态或适用范围'),
  `Review schedule dialog omitted required scope copy: ${JSON.stringify(state)}`)
  assert(!state.text.includes('当前提醒')
      && !state.text.includes('已设置')
      && !state.text.includes('未设置')
      && !state.text.includes(revisedBody)
      && !state.text.includes('Retrieval Keys')
      && !state.hasKicker
      && !state.hasInvalidCurrentBlock,
  `Review schedule dialog restored removed or out-of-scope content: ${JSON.stringify(state)}`)
  assert(state.selectedFocused,
    `Review schedule dialog did not autofocus its selected option: ${JSON.stringify(state)}`)
  if (hasReminder) {
    assert(state.selectedMode === 'custom' && state.customValue && state.clearVisible,
      `Existing reminder was not represented through the custom field: ${JSON.stringify(state)}`)
  } else {
    assert(state.selectedMode === '90' && !state.clearVisible && state.saveDisabled === false,
      `Unset reminder did not default to 90 days: ${JSON.stringify(state)}`)
  }
}

async function assertReviewScheduleFocusReturn(cdp) {
  try {
    await waitForExpression(cdp, `document.activeElement?.matches('.memory-more-button') === true`)
  } catch {
    const state = await evaluate(cdp, `({
      activeTag: document.activeElement?.tagName ?? null,
      activeText: document.activeElement?.textContent?.trim() ?? null,
      activeClass: document.activeElement?.className ?? null,
      triggerConnected: [...document.querySelectorAll('.ln-memory-library .ln-native-body [aria-labelledby^="memory-detail-"] button')]
        .some((button) => button.textContent?.trim() === '设置下次复核')
    })`)
    throw new Error(`Review schedule focus did not return to its trigger: ${JSON.stringify(state)}`)
  }
}

async function selectReviewScheduleMode(cdp, mode) {
  const selected = await evaluate(cdp, `(() => {
    const button = document.querySelector(
      ${JSON.stringify(`.memory-review-schedule-dialog [data-review-schedule-mode="${mode}"]`)}
    )
    if (!button || button.disabled) return false
    button.click()
    return true
  })()`)
  assert(selected, `Could not select review schedule mode ${mode}`)
  await waitForExpression(cdp, `document.querySelector(
    ${JSON.stringify(`.memory-review-schedule-dialog [data-review-schedule-mode="${mode}"]`)}
  )?.getAttribute('aria-checked') === 'true'`)
}

async function replaceReviewScheduleDateTime(cdp, value) {
  const changed = await evaluate(cdp, `(() => {
    const input = document.querySelector('#memory-review-schedule-time')
    if (!input || input.disabled) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  assert(changed, 'Review schedule datetime-local input was unavailable')
  await waitForExpression(cdp, `document.querySelector('#memory-review-schedule-time')?.value
    === ${JSON.stringify(value)}`)
}

async function browserLocalDateTime(cdp, calendarDays) {
  return evaluate(cdp, `(() => {
    const date = new Date()
    date.setDate(date.getDate() + ${Number(calendarDays)})
    date.setSeconds(0, 0)
    const pad = (value) => String(value).padStart(2, '0')
    return {
      local: String(date.getFullYear()).padStart(4, '0')
        + '-' + pad(date.getMonth() + 1)
        + '-' + pad(date.getDate())
        + 'T' + pad(date.getHours())
        + ':' + pad(date.getMinutes()),
      iso: date.toISOString()
    }
  })()`)
}

async function scheduleMemoryDirect(cdp, memory, reviewAfter) {
  assert(memory, 'Could not find the Memory for a direct schedule concurrency step')
  const result = await request(cdp, 'memory.review.schedule', {
    commandId: crypto.randomUUID(),
    command: {
      memoryId: memory.id,
      expectedVersion: memory.version,
      reviewAfter
    }
  })
  assert(result.status === 'applied',
    `Direct review schedule setup failed: ${JSON.stringify(result)}`)
}

async function retireMemoryDirect(cdp, memory) {
  assert(memory, 'Could not find the Memory for a direct retire concurrency step')
  const result = await request(cdp, 'memory.retire', {
    commandId: crypto.randomUUID(),
    command: {
      memoryId: memory.id,
      expectedVersion: memory.version
    }
  })
  assert(result.status === 'applied',
    `Direct Memory retirement setup failed: ${JSON.stringify(result)}`)
}

async function setPageZoom(cdp, percentage) {
  const factor = percentage / 100
  const width = Math.round(1440 / factor)
  const height = Math.round(920 / factor)
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: factor,
    mobile: false
  })
  await waitForExpression(cdp, `window.innerWidth === ${width} && window.innerHeight === ${height}`)
}

async function pressKey(cdp, key, code) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code })
}

async function createHearthMemory(cdp, body) {
  await clickButton(cdp, MEMORY_OVERVIEW_ACTIONS, '新增')
  await waitForSelector(cdp, '.memory-editor-dialog textarea')
  await replaceTextarea(cdp, body)
  await replaceRetrievalKeys(cdp, '验收记忆')
  await clickButton(cdp, '.memory-editor-dialog button', '保存记忆')
  await waitForEditorOutcome(cdp, 'create')
}

async function assertNoMemoryOnboarding(cdp, context) {
  const dialogOpen = await evaluate(cdp,
    `Boolean(document.querySelector('.memory-onboarding-dialog'))`)
  assert(dialogOpen === false,
    `${context} unexpectedly showed a removed Memory permission onboarding dialog`)
}

async function openMemory(cdp) {
  // 打包窗口现在是 LoomApp + SettingsPage（App.tsx → LoomApp）：设置从 rail 底部的账户菜单进，
  // 分区从 SettingsSidebar 的 .ln-settings-item 选。这两个入口都是 Radix 菜单/触发器，靠
  // pointerdown 打开，所以点击一律走真实鼠标事件而不是 element.click()。
  const alreadyOpen = await evaluate(cdp, `Boolean(document.querySelector('.ln-settings-list'))`)
  if (!alreadyOpen) {
    await clickWithPointer(cdp, `document.querySelector('.ln-user-button')`, 'the account menu trigger')
    await waitForSelector(cdp, '.ln-profile-menu')
    await clickWithPointer(cdp, `[...document.querySelectorAll('.ln-profile-menu [role="menuitem"]')]
      .find((item) => item.querySelector('span')?.textContent === '设置')`, 'the Settings menu item')
    await waitForSelector(cdp, '.ln-settings-list')
  }
  const navigation = await evaluate(cdp, `(() => {
    const item = [...document.querySelectorAll('.ln-settings-item')]
      .find((candidate) => candidate.textContent?.trim() === '记忆')
    if (!item || item.disabled) return null
    item.click()
    return { height: item.getBoundingClientRect().height }
  })()`)
  assert(navigation, 'Could not open long-term Memory from Settings')
  assert(navigation.height <= 40,
    `Memory navigation label wrapped unexpectedly (${navigation.height}px high)`)
  await waitForSelector(cdp, MEMORY_LIBRARY)
  // The route can be ready while the full-window startup canvas is still exiting.
  await waitForExpression(cdp, `!document.querySelector('.startup-loading-canvas')
    && document.querySelector(${JSON.stringify(MEMORY_LIBRARY)})?.getAttribute('aria-busy') === 'false'`)
  await waitForExpression(cdp, `!document.querySelector(${JSON.stringify(MEMORY_ERROR_MESSAGE)})`)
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

async function assertMemoryPageHeaderGeometry(cdp, context) {
  // 原生页头：LoomApp 的窗口栏是唯一 drag 区（native.css 的 .ln-topbar），设置页正文全在
  // .ln-frame > .ln-settings > .ln-settings-body > .ln-settings-content 里；记忆页自己不画页头，
  // “概览”分区的标题行（h2 + 动作槽）就是第一行内容，动作必须可点且不被 drag 区遮住。
  const state = await evaluate(cdp, `(() => {
    const app = document.querySelector('.ln-app')
    const topbar = document.querySelector('.ln-topbar')
    const frame = document.querySelector('.ln-frame')
    const settings = document.querySelector('.ln-settings')
    const body = document.querySelector('.ln-settings-body')
    const content = document.querySelector('.ln-settings-content')
    const title = document.querySelector('.ln-settings-title')
    const library = document.querySelector(${JSON.stringify(MEMORY_LIBRARY)})
    const section = library?.querySelector('[aria-labelledby="memory-overview"]')
    const head = section?.querySelector('.ln-settings-section-head')
    const heading = head?.querySelector('.ln-settings-section-title')
    const description = head?.querySelector('.ln-settings-section-description')
    const actions = head?.querySelector('.ln-settings-section-action')
    const firstAction = actions?.querySelector('button')
    const bounds = (node) => node ? node.getBoundingClientRect() : null
    const appBounds = bounds(app), topbarBounds = bounds(topbar), frameBounds = bounds(frame)
    const settingsBounds = bounds(settings), bodyBounds = bounds(body), contentBounds = bounds(content)
    const titleBounds = bounds(title), libraryBounds = bounds(library), headBounds = bounds(head)
    const layout = library?.querySelector('.ln-native-layout')
    const memoryNav = layout?.querySelector('.ln-native-nav')
    const memoryBody = layout?.querySelector('.ln-native-body')
    const layoutBounds = bounds(layout), memoryNavBounds = bounds(memoryNav), memoryBodyBounds = bounds(memoryBody)
    const layoutStyle = layout ? getComputedStyle(layout) : null
    const sectionBounds = bounds(section)
    const headingBounds = bounds(heading), descriptionBounds = bounds(description), actionBounds = bounds(actions)
    const firstActionBounds = bounds(firstAction)
    const firstActionHit = firstActionBounds
      ? document.elementFromPoint(
          firstActionBounds.left + firstActionBounds.width / 2,
          firstActionBounds.top + firstActionBounds.height / 2
        )
      : null
    const region = (node) => node ? getComputedStyle(node).getPropertyValue('-webkit-app-region') : null
    const round = (value) => value == null ? null : Math.round(value * 10) / 10
    return {
      hasNativeApp: Boolean(app),
      hasWindowDragStrip: Boolean(topbar),
      dragStripTop: round(topbarBounds?.top),
      dragStripLeft: round(topbarBounds?.left),
      dragStripWidth: round(topbarBounds?.width),
      dragStripHeight: round(topbarBounds?.height),
      dragStripRegion: region(topbar),
      frameTop: round(frameBounds?.top),
      frameBottom: round(frameBounds?.bottom),
      contentTop: round(settingsBounds?.top),
      contentWidth: round(contentBounds?.width),
      contentLeft: round(contentBounds?.left),
      contentRight: round(contentBounds?.right),
      settingsLeft: round(settingsBounds?.left),
      settingsRight: round(settingsBounds?.right),
      bodyLeft: round(bodyBounds?.left),
      bodyRight: round(bodyBounds?.right),
      appWidth: round(appBounds?.width),
      frameLeft: round(frameBounds?.left),
      frameRight: round(frameBounds?.right),
      bodyTop: round(bodyBounds?.top),
      titleText: title?.textContent?.trim() ?? null,
      titleTop: round(titleBounds?.top),
      titleBottom: round(titleBounds?.bottom),
      libraryTop: round(libraryBounds?.top),
      headingText: heading?.textContent?.trim() ?? null,
      headTop: round(headBounds?.top),
      headRegion: region(head),
      headingAlignment: head ? getComputedStyle(head).alignItems : null,
      titleBorderBottom: title ? getComputedStyle(title).borderBottomWidth : null,
      topBorderWidth: library ? getComputedStyle(library).borderTopWidth : null,
      // 桌面记忆列表轨的固定 172px 栅格；正文从轨道右缘开始，不是浮在轨道下面。
      memoryListTrack: layoutStyle ? parseFloat(layoutStyle.gridTemplateColumns) : null,
      memoryNavWidth: round(memoryNavBounds?.width),
      memoryBodyOffset: layoutBounds && memoryBodyBounds ? round(memoryBodyBounds.left - layoutBounds.left) : null,
      hasKicker: Boolean(document.querySelector('.memory-page-kicker, .ln-memory-library .app-dialog-kicker')),
      firstActionClickable: Boolean(firstAction && firstActionHit
        && (firstActionHit === firstAction || firstAction.contains(firstActionHit))),
      // 动作行与标题/说明列的底部对齐（settings-page.css 的 .ln-settings-section-head align-items:flex-end）。
      actionCenterDelta: headingBounds && actionBounds
        ? round((actionBounds.top + actionBounds.bottom - headingBounds.top - headingBounds.bottom) / 2)
        : null,
      baselineDelta: descriptionBounds && actionBounds
        ? round(descriptionBounds.bottom - actionBounds.bottom)
        : null,
      actionRightDelta: actionBounds && sectionBounds
        ? round(sectionBounds.right - actionBounds.right)
        : null,
      appRegion: region(app),
      settingsRegion: region(settings)
    }
  })()`)
  assert(state.hasNativeApp && state.hasWindowDragStrip,
    `${context} is not the native LOOM window: ${JSON.stringify(state)}`)
  assert(
    Math.abs(state.dragStripTop) <= 0.5
      && Math.abs(state.dragStripLeft) <= 0.5
      && Math.abs(state.dragStripWidth - state.appWidth) <= 0.5
      && Math.abs(state.dragStripHeight - 42) <= 0.5
      && state.dragStripRegion === 'drag'
      && Math.abs(state.frameTop - 42) <= 0.5
      && Math.abs(state.bodyTop - state.frameTop) <= 0.5
      && state.titleText === '记忆'
      && Math.abs(state.titleTop - state.bodyTop - 32) <= 1
      && Math.abs(state.libraryTop - (state.titleBottom + 28)) <= 1
      && state.contentWidth <= 760.5
      && state.contentLeft >= state.frameLeft
      && state.contentRight <= state.frameRight + 0.5
      && Math.abs((state.contentLeft + state.contentRight) / 2
        - (state.bodyLeft + state.bodyRight) / 2) <= 0.5
      && state.headRegion !== 'drag'
      && state.topBorderWidth === '0px'
      && state.memoryListTrack === 172
      && Math.abs(state.memoryNavWidth - 172) <= 0.5
      && Math.abs(state.memoryBodyOffset - 172) <= 0.5
      && state.headingAlignment === 'flex-end'
      && state.headingText === '概览'
      && !state.hasKicker
      && state.firstActionClickable
      && Math.abs(state.baselineDelta) <= 0.75
      && Math.abs(state.actionRightDelta - 2) <= 1,
    `${context} did not match the native settings page header contract: ${JSON.stringify(state)}`
  )
  return state
}

/** 日夜两套主题下，记忆页标题与说明必须对实际画布保持可读的对比度（WCAG AA：正文 4.5，标题更高）。 */
async function assertMemoryPageContrast(cdp, expectedTheme) {
  const state = await evaluate(cdp, `(() => {
    const app = document.querySelector('.ln-app')
    const title = document.querySelector('.ln-memory-library .ln-settings-section-title')
    const description = document.querySelector('.ln-memory-library .ln-settings-section-description')
    const frame = document.querySelector('.ln-frame')
    const color = (node) => node ? getComputedStyle(node).color : null
    const background = frame ? getComputedStyle(frame).backgroundColor : null
    const parse = (value) => {
      const match = value?.match(/^rgba?\\(([^)]+)\\)$/)
      if (!match) return null
      const [red, green, blue, alpha = 1] = match[1].split(',').map(Number)
      return [red, green, blue, alpha]
    }
    const composite = (foreground, backdrop) => {
      const front = parse(foreground), back = parse(backdrop)
      if (!front || !back) return null
      const [red, green, blue, alpha] = front
      if (alpha >= 1) return [red, green, blue]
      const [backRed, backGreen, backBlue] = back
      return [
        red * alpha + backRed * (1 - alpha),
        green * alpha + backGreen * (1 - alpha),
        blue * alpha + backBlue * (1 - alpha)
      ]
    }
    const luminance = (rgb) => {
      const [red, green, blue] = rgb.map((channel) => {
        const value = channel / 255
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue
    }
    const contrast = (foreground, backdrop) => {
      const front = parse(foreground)?.slice(0, 3), back = backdrop
      if (!front || !back) return null
      const lighter = Math.max(luminance(front), luminance(back))
      const darker = Math.min(luminance(front), luminance(back))
      return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100
    }
    const appBackground = app ? getComputedStyle(app).backgroundColor : null
    const effectiveBackground = composite(background, appBackground)
    return {
      theme: app?.dataset.theme ?? null,
      titleColor: color(title),
      descriptionColor: color(description),
      background,
      appBackground,
      effectiveBackground,
      titleContrast: contrast(color(title), effectiveBackground),
      descriptionContrast: contrast(color(description), effectiveBackground)
    }
  })()`)
  assert(state.theme === expectedTheme,
    `${expectedTheme}: Memory page rendered under the wrong theme: ${JSON.stringify(state)}`)
  assert(state.titleContrast !== null && state.titleContrast >= 7,
    `${expectedTheme}: Memory section title contrast is too low: ${JSON.stringify(state)}`)
  assert(state.descriptionContrast !== null && state.descriptionContrast >= 4.5,
    `${expectedTheme}: Memory section description contrast is too low: ${JSON.stringify(state)}`)
  return state
}

async function chooseMemoryTab(cdp, label) {
  await clickButton(cdp, MEMORY_SCOPE_TABS, label)
  await waitForExpression(cdp, `[
    ...document.querySelectorAll(${JSON.stringify(MEMORY_SCOPE_TABS)})
  ].some((button) => (button.textContent?.trim() === ${JSON.stringify(label)}
      || [...button.childNodes].some((node) =>
        node.nodeType === Node.TEXT_NODE && node.textContent?.trim() === ${JSON.stringify(label)}))
    && button.getAttribute('aria-pressed') === 'true')`)
}

async function clickMemoryAction(cdp, body, label) {
  const selected = await evaluate(cdp, `(() => {
    const row = [...document.querySelectorAll('.ln-memory-library .ln-native-nav > button')]
      .find((candidate) => candidate.querySelector('.ln-row-copy > strong')?.textContent
        === ${JSON.stringify(body)})
    if (!row) return false
    row.click()
    return true
  })()`)
  assert(selected, `Could not select Memory "${body}"`)
  await waitForExpression(cdp, `document.querySelector('.ln-memory-library [aria-label="记忆正文"]')?.textContent
    === ${JSON.stringify(body)}`)
  if (['设置下次复核', '停止沿用', '永久遗忘'].includes(label)) {
    await evaluate(cdp, `document.querySelector('.memory-more-button')?.focus()`)
    await pressKey(cdp, 'Enter', 'Enter')
    await waitForSelector(cdp, '.memory-actions-menu')
  }
  const clicked = await evaluate(cdp, `(() => {
    const button = [...document.querySelectorAll('.ln-memory-library .ln-native-body [aria-labelledby^="memory-detail-"] button, .memory-actions-menu [role=menuitem]')]
      .find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(label)})
    if (!button) return false
    button.focus()
    button.click()
    return true
  })()`)
  assert(clicked, `Could not click Memory action "${label}" for "${body}"`)
}

async function waitForEditorOutcome(cdp, operation) {
  await waitForExpression(cdp, `!document.querySelector('.memory-editor-dialog')
    || Boolean(document.querySelector(${JSON.stringify(MEMORY_ERROR_MESSAGE)}))`, 60_000)
  const state = await evaluate(cdp, `({
    dialogOpen: Boolean(document.querySelector('.memory-editor-dialog')),
    error: document.querySelector(${JSON.stringify(MEMORY_ERROR_MESSAGE)})?.textContent ?? null
  })`)
  assert(!state.dialogOpen, `Memory ${operation} failed in the packaged UI: ${state.error ?? 'unknown error'}`)
}

async function replaceTextarea(cdp, value) {
  const changed = await evaluate(cdp, `(() => {
    const textarea = document.querySelector('.memory-editor-dialog textarea')
    if (!textarea) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
    setter?.call(textarea, ${JSON.stringify(value)})
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  assert(changed, 'Memory editor textarea was unavailable')
  await waitForExpression(cdp, `document.querySelector('.memory-editor-dialog textarea')?.value
    === ${JSON.stringify(value)}`)
}

async function replaceRetrievalKeys(cdp, value) {
  const changed = await evaluate(cdp, `(() => {
    const input = document.querySelector('#memory-key-input')
    if (!input) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  assert(changed, 'Memory editor Retrieval Keys input was unavailable')
  await waitForExpression(cdp, `[...document.querySelectorAll('.memory-editor-dialog input')]
    .some((input) => input.value === ${JSON.stringify(value)})`)
}

async function clickButton(cdp, selector, label) {
  const clicked = await evaluate(cdp, `(() => {
    const button = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find((candidate) => candidate.textContent?.trim() === ${JSON.stringify(label)}
        || [...candidate.childNodes].some((node) =>
          node.nodeType === Node.TEXT_NODE && node.textContent?.trim() === ${JSON.stringify(label)}))
    if (!button || button.disabled) return false
    button.click()
    return true
  })()`)
  assert(clicked, `Could not click enabled button "${label}" within ${selector}`)
}

async function request(cdp, method, params = {}) {
  return evaluate(cdp, `window.rovai.request(${JSON.stringify(method)}, ${JSON.stringify(params)})`, true)
}

/** 日夜切换走两条真实通道，缺一不可，谁失败都直接让验收失败：
 * 1) legacy appearance port：只负责旧全局主题 `<html data-theme>`（theme.css 的
 *    `:root[data-theme]` token，记忆对话框等 legacy 面板靠它渲染）。它改不了原生窗口，
 *    不能拿它当原生主题的证据。
 * 2) 原生窗口的 `.ln-app[data-theme]`（sessionStorage loom.native.theme 由 LoomApp 自己写）
 *    只能由设置页「偏好设置 → 外观 → 主题」的真实可见控件切换：Radix 菜单靠 pointerdown
 *    开合，所以账户菜单、主题触发器、主题选项都走真实指针事件，而不是 element.click()；
 *    等不到 `.ln-app[data-theme]` 变成目标主题就抛错，不兜底、不拿日间截图冒充夜间。
 * 切换完成后回记忆页，再回报观察到的原生主题。 */
async function setTheme(cdp, preference) {
  await evaluate(cdp, `window.rovai.appearance.setPreference(${JSON.stringify(preference)})`, true)
  const expectedTheme = preference === 'night' ? 'night' : 'day'
  await waitForExpression(cdp,
    `document.documentElement.dataset.theme === ${JSON.stringify(expectedTheme)}`)
  await switchNativeThemeThroughPreferences(cdp, expectedTheme)
  await openMemory(cdp)
  return evaluate(cdp, `document.querySelector('.ln-app')?.dataset.theme ?? null`)
}

/** 原生主题的真实 UI 切换：账户菜单 → 设置 → 偏好设置 → 外观 → 主题（ChoiceMenu）。 */
async function switchNativeThemeThroughPreferences(cdp, theme) {
  const optionLabel = theme === 'night' ? '深色' : '浅色'
  const settingsOpen = await evaluate(cdp, `Boolean(document.querySelector('.ln-settings-list'))`)
  if (!settingsOpen) {
    // 整窗启动画布退场前会盖住轨道，先等它真正离开再点账户菜单。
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
      `document.querySelector('.ln-app')?.dataset.theme === ${JSON.stringify(theme)}`)
  } catch (error) {
    throw new Error(`The native theme control did not switch .ln-app[data-theme] to ${theme}: ${error.message}`)
  }
}

async function hasText(cdp, selector, text) {
  return evaluate(cdp, `document.querySelector(${JSON.stringify(selector)})?.textContent
    ?.includes(${JSON.stringify(text)}) === true`)
}

async function waitForText(cdp, selector, text) {
  try {
    await waitForExpression(cdp, `[...document.querySelectorAll(${JSON.stringify(selector)})]
      .some((node) => node.textContent === ${JSON.stringify(text)})`, 30_000)
  } catch {
    const visible = await evaluate(cdp, `document.querySelector('.memory-library')?.textContent ?? ''`)
    throw new Error(`Memory UI did not show ${JSON.stringify(text)}. Visible content: ${JSON.stringify(visible)}`)
  }
}

async function waitForTextToDisappear(cdp, selector, text) {
  await waitForExpression(cdp, `![...document.querySelectorAll(${JSON.stringify(selector)})]
    .some((node) => node.textContent === ${JSON.stringify(text)})`)
}

async function assertNoHorizontalOverflow(cdp, context) {
  const state = await evaluate(cdp, `({
    documentOverflow: document.documentElement.scrollWidth > window.innerWidth,
    contentOverflow: [...document.querySelectorAll('.ln-frame, .ln-settings, .ln-settings-body, .ln-settings-content, .ln-memory-library, .ln-native-layout, .ln-native-body, .memory-review-schedule-dialog, .memory-review-schedule-dialog .app-dialog-body')]
      .some((node) => node.scrollWidth > node.clientWidth + 1)
  })`)
  assert(!state.documentOverflow && !state.contentOverflow,
    `${context} has horizontal overflow: ${JSON.stringify(state)}`)
}


async function enforceChineseInterface(cdp) {
  const snapshot = await evaluate(cdp,
    `window.rovai.generalPreferences.setInterfaceLanguagePreference('zh-CN')
      .then(() => window.rovai.generalPreferences.getInterfaceLanguage())`, true)
  assert(snapshot?.interfaceLanguagePreference === 'zh-CN' && snapshot.interfaceLanguage === 'zh-CN',
    `Could not pin the isolated interface language to zh-CN: ${JSON.stringify(snapshot)}`)
  await waitForExpression(cdp, `document.documentElement.lang === 'zh-CN'`, 15_000)
}

async function launchApp(port, width, height) {
  const executable = appExecutablePath(appPath, { generation: appGeneration })
  const stderr = []
  const child = spawn(executable, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dataDir}`
  ], {
    cwd: root,
    env: { ...process.env, ROVAI_ALLOW_ISOLATED_INSTANCE: '1', ROVAI_DISABLE_AUTO_UPDATE_CHECKS: '1' },
    stdio: ['ignore', 'ignore', 'pipe']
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
    await waitForExpression(cdp, `Boolean(window.rovai && document.querySelector('.ln-app'))`, 45_000)
    await enforceChineseInterface(cdp)
    await waitForExpression(cdp, `Boolean(
      document.querySelector('.ln-rail [aria-label="主要页面"]')
      && document.querySelector('.ln-user-button:not(:disabled)')
    )`, 45_000)
    const health = await request(cdp, 'health.check')
    const expectedDatabasePath = await realpath(join(dataDir, 'rovai.sqlite'))
    const actualDatabasePath = await realpath(health.database.path)
    assert(actualDatabasePath === expectedDatabasePath,
      `Isolated App opened the wrong database: ${JSON.stringify({ expectedDatabasePath, actualDatabasePath })}`)
    return { cdp, child, port, stderr }
  } catch (error) {
    cdp?.close()
    await terminateChild(child)
    throw error
  }
}

async function closeApp(running) {
  try {
    await Promise.race([
      running.cdp.send('Browser.close'),
      wait(1_000)
    ])
  } catch {
    // The isolated test instance may already have exited.
  }
  running.cdp.close()
  const startedAt = Date.now()
  while (Date.now() - startedAt < 5_000) {
    try {
      await fetch(`http://127.0.0.1:${running.port}/json`)
    } catch {
      await terminateChild(running.child)
      return
    }
    await wait(100)
  }
  await terminateChild(running.child)
  throw new Error(`Isolated packaged App did not close on debug port ${running.port}`)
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
    if (await evaluate(cdp, expression)) return
    await wait(100)
  }
  if (await evaluate(cdp, expression)) return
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

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function wait(milliseconds) {
  return new Promise((resolveWait) => setTimeout(resolveWait, milliseconds))
}
