import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  stat,
  writeFile
} from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { seedCompletedOnboardingForAcceptance } from './lib/dev-desktop.mjs'
import { resolvePackageGeneration } from './lib/package-generation.mjs'

const root = resolve(import.meta.dirname, '..')
const appPath = resolve(
  process.argv[2] ?? join(root, 'dist', 'mac-arm64', 'LOOM.app')
)
// The App is started by bundle name only (`open -na`), so the bundle it is handed
// decides the generation: the current LOOM App by default, and the pre-rename
// Rovai App only when that bundle is passed explicitly. Resolving it here refuses
// an unknown bundle instead of starting something unintended.
resolvePackageGeneration({ inferredFrom: basename(appPath) })
const dataDir = process.env.ROVAI_MEMBER_AVATAR_ACCEPT_DATA_DIR
  ?? await mkdtemp(join(tmpdir(), 'rovai-member-avatar-ui-accept-'))
const outputDir = process.env.ROVAI_MEMBER_AVATAR_ACCEPT_OUTPUT_DIR
  ?? await mkdtemp(join(tmpdir(), 'rovai-member-avatar-ui-captures-'))
const firstPort = Number(process.env.ROVAI_MEMBER_AVATAR_ACCEPT_DEBUG_PORT ?? 9451)
const databasePath = join(dataDir, 'rovai.sqlite')
const customDisplayName = '自定义受管伙伴'
const uiCreatedDisplayName = '自定义像素伙伴'
const ACTIVE_MEMBER = '.member-editor-page:not([hidden])'
const acceptanceExecutablePath = '/usr/bin/true'
const acceptanceExecutableFingerprint = `sha256:${createHash('sha256')
  .update(await readFile(acceptanceExecutablePath))
  .digest('hex')}`
const acceptanceModelCatalog = JSON.stringify([{
  id: 'gpt-avatar-accept',
  displayName: 'Avatar Acceptance Runtime',
  isDefault: true,
  hidden: false,
  deprecated: false,
  options: []
}])
const acceptancePermissionOptions = JSON.stringify([
  {
    key: 'sandbox_mode',
    label: 'Sandbox',
    description: '',
    valueType: 'enum',
    choices: [{ value: 'workspace-write', label: 'workspace-write' }],
    recommendedValue: 'workspace-write',
    scope: 'session',
    risk: 'normal',
    supported: true,
    required: true,
    unsupportedReason: null
  },
  {
    key: 'approval_policy',
    label: 'Approval policy',
    description: '',
    valueType: 'enum',
    choices: [{ value: 'on-request', label: 'on-request' }],
    recommendedValue: 'on-request',
    scope: 'session',
    risk: 'normal',
    supported: true,
    required: true,
    unsupportedReason: null
  }
])

seedCompletedOnboardingForAcceptance(dataDir)
await mkdir(outputDir, { recursive: true })

let first = null
let second = null
let third = null
let customAvatarRef = null
let orphanAvatarRef = null
try {
  first = await launchApp(firstPort, 1440, 920)
  await setTheme(first.cdp, 'day')
  await waitForSelector(first.cdp, '.new-conversation-main')
  const homeSurfaceState = await evaluate(first.cdp, `({
    workspace: getComputedStyle(document.querySelector('.new-conversation-workspace')).backgroundColor,
    main: getComputedStyle(document.querySelector('.new-conversation-main')).backgroundColor,
    sidebar: getComputedStyle(document.querySelector('.unified-sidebar')).backgroundColor
  })`)
  assert(
    homeSurfaceState.workspace === 'rgb(255, 255, 255)'
      && homeSurfaceState.main === 'rgb(255, 255, 255)'
      && homeSurfaceState.sidebar === 'rgb(243, 244, 244)',
    `Home surface colors drifted: ${JSON.stringify(homeSurfaceState)}`
  )
  const homeDayCapture = join(outputDir, 'home-day.png')
  await capture(first.cdp, homeDayCapture)

  await openMembers(first.cdp)
  const seededProfiles = await request(first.cdp, 'members.list')
  assert(
    seededProfiles.length === 1
      && seededProfiles[0].displayName === 'Pi 主助手'
      && seededProfiles[0].presence === 'present'
      && seededProfiles[0].avatarRef === null
      && !Object.hasOwn(seededProfiles[0], 'handle'),
    `Fresh library is not the single neutral Pi lead: ${JSON.stringify(seededProfiles)}`
  )
  const piAgentId = seededProfiles[0].agentId
  await selectMember(first.cdp, 'Pi 主助手')
  await assertFallbackRenditions(first.cdp, 'Fresh Pi library')
  await assertNoHorizontalOverflow(first.cdp, '1440×920 day Pi detail')
  const fallbackCapture = join(outputDir, 'member-avatar-fallback-day.png')
  await capture(first.cdp, fallbackCapture)

  // The current picker has no preset cards: a bot shape is saved as an
  // ordinary managed PNG and referenced by a controlled bot ref.
  await setBotAvatar(first.cdp, piAgentId)
  const seededBot = await waitForProfile(first.cdp, piAgentId, (profile) =>
    profile.avatarRef?.startsWith('rovai://member-avatar/bot/'))
  assert(
    /^rovai:\/\/member-avatar\/bot\/[a-z][a-z0-9-]{0,47}\/[0-9a-f]{6}\/[0-9a-f-]{36}\/v1$/.test(
      seededBot.avatarRef ?? ''
    ),
    `Bot shape avatar was not saved as a controlled reference: ${JSON.stringify(seededBot)}`
  )
  await assertBotRendition(first.cdp)
  const dayCapture = join(outputDir, 'member-avatar-bot-day.png')
  await capture(first.cdp, dayCapture)

  await openCreateEditor(first.cdp)
  await assertCreatePageFits(first.cdp, '1440×920 day create page')
  const createState = await evaluate(first.cdp, `({
    presetCards: document.querySelectorAll('.member-preset-card, .avatar-picker-presets').length,
    title: document.querySelector('${ACTIVE_MEMBER} .member-profile-title h1')?.textContent?.trim()
  })`)
  assert(
    createState.presetCards === 0 && createState.title === '新增队员',
    `Create page still exposes a preset roster or wrong title: ${JSON.stringify(createState)}`
  )
  const dayCreateCapture = join(outputDir, 'member-avatar-create-day.png')
  await capture(first.cdp, dayCreateCapture)
  await replaceIdentityInput(first.cdp, '名称', uiCreatedDisplayName)
  await mouseClick(first.cdp, `${ACTIVE_MEMBER} .member-identity-form button[aria-label="创建队员"]`)
  await waitForText(first.cdp, '.member-sidebar-copy strong', uiCreatedDisplayName)
  let uiCreated = (await request(first.cdp, 'members.list'))
    .find((profile) => profile.displayName === uiCreatedDisplayName)
  assert(
    /^agent_[1-9]\d*$/.test(uiCreated?.agentId ?? '')
      && uiCreated?.agentId !== piAgentId
      && !Object.hasOwn(uiCreated, 'handle')
      && uiCreated.avatarRef === null,
    `Identity-only create did not use a generated internal ID: ${JSON.stringify(uiCreated)}`
  )
  const uiCreatedAgentId = uiCreated.agentId
  await selectMember(first.cdp, uiCreatedDisplayName)
  await setBotAvatar(first.cdp, uiCreatedAgentId)
  uiCreated = await waitForProfile(first.cdp, uiCreatedAgentId, (profile) =>
    profile.avatarRef?.startsWith('rovai://member-avatar/bot/'))
  assert(
    uiCreated.avatarRef !== seededBot.avatarRef,
    'Independent avatar save reused the seeded member reference'
  )
  const seededAfterCreate = await request(first.cdp, 'members.get', { agentId: piAgentId })
  assert(
    seededAfterCreate.displayName === 'Pi 主助手'
      && seededAfterCreate.avatarRef === seededBot.avatarRef,
    `Creating or editing another member mutated the Pi lead: ${JSON.stringify(seededAfterCreate)}`
  )

  const managed = await createManagedProfile(first.cdp, customDisplayName)
  customAvatarRef = managed.avatarRef
  orphanAvatarRef = await saveManagedAvatar(first.cdp, '#74628f', '#a99ad0')
  await reloadRenderer(first.cdp)
  await openMembers(first.cdp)
  await waitForText(first.cdp, '.member-sidebar-copy strong', customDisplayName)
  await selectMember(first.cdp, customDisplayName)
  await waitForManagedRendition(first.cdp)

  await closeApp(first)
  first = null
  await simulateV24AvatarSchema({ piAgentId, managedAgentId: managed.agentId })

  second = await launchApp(firstPort + 1, 1040, 700)
  await setTheme(second.cdp, 'night')
  const upgradedProfiles = await request(second.cdp, 'members.list')
  const upgradedPi = upgradedProfiles.find((profile) => profile.agentId === piAgentId)
  const restartedManaged = upgradedProfiles.find((profile) => profile.agentId === managed.agentId)
  assert(
    upgradedPi?.displayName === 'Pi 主助手'
      && upgradedPi.presence === 'present'
      && upgradedPi.avatarRef === null,
    `Migration invented an avatar or changed the seeded Pi Profile: ${JSON.stringify(upgradedPi)}`
  )
  assert(
    restartedManaged?.displayName === customDisplayName
      && restartedManaged.presence === 'away'
      && restartedManaged.avatarRef === customAvatarRef,
    `Migration changed non-avatar managed Profile fields: ${JSON.stringify(restartedManaged)}`
  )
  await restoreAcceptanceRuntimeSnapshot()
  const readyCustom = await waitForProfile(second.cdp, managed.agentId, (profile) =>
    profile.runtimeReadiness?.status === 'ready')
  assert(
    readyCustom.runtimeReadiness?.status === 'ready',
    `Managed custom Profile was not Runtime Ready after restart: ${JSON.stringify(readyCustom.runtimeReadiness)}`
  )
  await setPresence(second.cdp, managed.agentId, 'present')

  await openMembers(second.cdp)
  await selectMember(second.cdp, customDisplayName)
  await waitForManagedRendition(second.cdp)
  await openNewConversation(second.cdp)
  await waitForExpression(second.cdp, `(() => {
    const dialog = document.querySelector('.new-camp-dialog')
    return dialog?.querySelector('h2')?.textContent === '新对话'
      && !dialog.textContent.includes('协作方式')
      && !dialog.textContent.includes('暂未开放')
      && dialog.querySelector('.compact-primary')?.textContent?.trim() === '新建'
  })()`)
  const newConversationCapture = join(outputDir, 'new-conversation-no-default-recipient.png')
  await capture(second.cdp, newConversationCapture)
  await openMemberPicker(second.cdp)
  await waitForExpression(second.cdp, `(() => {
    return [...document.querySelectorAll('.new-camp-member-grid .compact-option')]
      .some((candidate) => candidate.textContent?.includes(${JSON.stringify(customDisplayName)}))
  })()`, 30_000)
  await waitForExpression(second.cdp, `(() => {
    const option = [...document.querySelectorAll('.new-camp-member-grid .compact-option')]
      .find((candidate) => candidate.textContent?.includes(${JSON.stringify(customDisplayName)}))
    return option?.querySelector('.member-avatar img[src^="blob:"]')?.naturalWidth > 0
  })()`, 30_000)
  await mouseClick(second.cdp, '.new-camp-dialog .compact-close')
  await waitForExpression(second.cdp, `!document.querySelector('.new-camp-dialog')`, 30_000)
  await openMembers(second.cdp)
  await selectMember(second.cdp, customDisplayName)
  await waitForManagedRendition(second.cdp)
  await assertThemeRendition(second.cdp, 'night')
  await assertNoHorizontalOverflow(second.cdp, '1040×700 Steel Night')
  const nightCapture = join(outputDir, 'member-avatar-night-compact.png')
  await capture(second.cdp, nightCapture)

  await openCreateEditor(second.cdp)
  await assertCreatePageFits(second.cdp, '1040×700 compact night create page')
  const nightCreateCapture = join(
    outputDir,
    'member-avatar-create-night-compact.png'
  )
  await capture(second.cdp, nightCreateCapture)
  await mouseClick(second.cdp, `${ACTIVE_MEMBER} .member-identity-form .member-editor-cancel`)
  await waitForExpression(second.cdp, `!document.querySelector('${ACTIVE_MEMBER} .member-identity-form button[aria-label="创建队员"]')`)

  await openMemberMenuAction(second.cdp, '暂时离队')
  await waitForSelector(second.cdp, `${ACTIVE_MEMBER} .member-presence-label.presence-away`)
  const awayCustom = await waitForProfile(second.cdp, managed.agentId, (profile) =>
    profile.presence === 'away')
  assert(awayCustom.presence === 'away', 'Managed Profile did not become away')

  await closeApp(second)
  second = null
  const customAssetDirectory = managedAssetDirectory(customAvatarRef)
  const orphanAssetDirectory = managedAssetDirectory(orphanAvatarRef)
  await assertPrivateAssetDirectory(customAssetDirectory)
  await assertPrivateAssetDirectory(orphanAssetDirectory)
  await rename(
    join(customAssetDirectory, 'icon-192.png'),
    join(customAssetDirectory, 'icon-192.missing')
  )

  third = await launchApp(firstPort + 2, 1040, 700)
  await openMembers(third.cdp)
  await waitForText(third.cdp, '.member-sidebar-copy strong', customDisplayName)
  await selectMember(third.cdp, customDisplayName)
  await waitForExpression(third.cdp, `(() => {
    const row = [...document.querySelectorAll('.member-sidebar-select')]
      .find((candidate) => candidate.querySelector('strong')?.textContent === ${JSON.stringify(customDisplayName)})
    return row?.querySelector('.member-avatar-fallback')?.textContent?.trim() === '自'
  })()`)
  assert(
    (await request(third.cdp, 'members.list'))
      .find((profile) => profile.agentId === managed.agentId)?.presence === 'away',
    'Away managed Profile disappeared after a rendition file was lost'
  )

  console.log(JSON.stringify({
    ok: true,
    app: basename(appPath),
    dataDir,
    outputDir,
    verified: {
      freshLibrarySeedsOnlyPi: true,
      homeRightSurfaceWhiteAndSidebarPreserved: true,
      neutralFallbackRendition: true,
      botShapeSaveAndRender: true,
      identityOnlyCreateGeneratedInternalId: true,
      independentBotAvatarSave: true,
      createPageHasNoPresetCards: true,
      packagedManagedSaveReadIpc: true,
      managedRestartPersistence: true,
      managedRuntimeReadyAfterMigration: true,
      migrationPreservesNonAvatarProfileFields: true,
      awayAssetRetention: true,
      orphanAssetRetention: true,
      missingIconControlledFallback: true,
      dayAndNightLayouts: true,
      horizontalOverflow: false
    },
    captures: {
      home: homeDayCapture,
      fallback: fallbackCapture,
      day: dayCapture,
      dayCreatePage: dayCreateCapture,
      newConversation: newConversationCapture,
      compactNight: nightCapture,
      compactNightCreatePage: nightCreateCapture
    }
  }, null, 2))
} finally {
  if (first) await closeApp(first)
  if (second) await closeApp(second)
  if (third) await closeApp(third)
}

async function assertFallbackRenditions(cdp, context) {
  await waitForExpression(cdp,
    `[...document.querySelectorAll('.member-sidebar .member-avatar-fallback')].length === 1`)
  const state = await evaluate(cdp, `(() => {
    const portrait = document.querySelector('${ACTIVE_MEMBER} .member-avatar-trigger')
    return {
      sidebarFallbacks: document.querySelectorAll('.member-sidebar .member-avatar-fallback').length,
      headerFallback: portrait?.querySelector('.member-avatar-fallback')?.textContent?.trim(),
      headerImages: portrait?.querySelectorAll('img').length,
      presetCards: document.querySelectorAll('.member-preset-card, .avatar-picker-presets').length
    }
  })()`)
  assert(
    state.sidebarFallbacks === 1
      && state.headerFallback === 'P'
      && state.headerImages === 0
      && state.presetCards === 0,
    `${context} did not render the neutral name badge: ${JSON.stringify(state)}`
  )
}

async function assertBotRendition(cdp) {
  await waitForExpression(cdp,
    `Boolean(document.querySelector('${ACTIVE_MEMBER} .member-avatar-trigger .member-avatar-bot'))
      && Boolean(document.querySelector('.member-sidebar .member-avatar-bot'))`)
}

async function waitForManagedRendition(cdp) {
  await waitForExpression(cdp,
    `document.querySelector('${ACTIVE_MEMBER} .member-avatar-trigger img[src^="blob:"]')?.naturalWidth > 0`)
  await waitForExpression(cdp,
    `[...document.querySelectorAll('.member-sidebar .member-avatar img[src^="blob:"]')]
      .every((image) => image.complete && image.naturalWidth > 0)`)
}

async function assertThemeRendition(cdp, theme) {
  const actual = await evaluate(cdp, `document.documentElement.dataset.theme`)
  assert(actual === theme, `Expected ${theme} theme, found ${actual}`)
}

async function setBotAvatar(cdp, agentId) {
  await mouseClick(cdp, `${ACTIVE_MEMBER} .member-editor-image-button`)
  await waitForSelector(cdp, '.avatar-picker-dialog')
  await waitForExpression(cdp,
    `document.querySelectorAll('.avatar-picker-bot-shape-option').length > 0`)
  await mouseClick(cdp, '.avatar-picker-bot-apply')
  await waitForExpression(cdp, `!document.querySelector('.avatar-picker-dialog')`, 30_000)
  await waitForExpression(cdp,
    `document.querySelector('${ACTIVE_MEMBER} .member-identity-form button[aria-label="保存队员信息"]:not(:disabled)')`)
  await mouseClick(cdp, `${ACTIVE_MEMBER} .member-identity-form button[aria-label="保存队员信息"]`)
  await waitForProfile(cdp, agentId, (profile) =>
    profile.avatarRef?.startsWith('rovai://member-avatar/bot/'))
}

async function createManagedProfile(cdp, displayName) {
  const avatarRef = await saveManagedAvatar(cdp, '#39777a', '#7db8b6')
  const result = await request(cdp, 'members.create', {
    commandId: crypto.randomUUID(),
    command: {
      displayName,
      teamRole: '本地图片验收',
      professionalResponsibilities: '验证受管图片在重启、归档和文件缺失时保持受控行为。',
      personalityTraits: ['可验证'],
      workingPrinciples: '',
      growthTopic: ''
    }
  })
  assert(result.status === 'applied', `Could not create managed Profile: ${JSON.stringify(result)}`)
  const agentId = result.resultEntity.entityId
  const profile = await request(cdp, 'members.get', { agentId })
  const avatarResult = await request(cdp, 'members.avatar.set', {
    commandId: crypto.randomUUID(),
    command: { agentId, expectedVersion: profile.version, avatarRef }
  })
  assert(avatarResult.status === 'applied', `Could not set managed Profile avatar: ${JSON.stringify(avatarResult)}`)
  return { agentId, avatarRef }
}

async function saveManagedAvatar(cdp, sourceColor, iconColor) {
  return evaluate(cdp, `(async () => {
    async function png(size, color) {
      const canvas = document.createElement('canvas')
      canvas.width = size
      canvas.height = size
      const context = canvas.getContext('2d')
      context.fillStyle = color
      context.fillRect(0, 0, size, size)
      context.fillStyle = '#ffffff'
      context.beginPath()
      context.arc(size / 2, size / 2, size * 0.26, 0, Math.PI * 2)
      context.fill()
      const blob = await new Promise((resolve, reject) =>
        canvas.toBlob((value) => value ? resolve(value) : reject(new Error('PNG encode failed')), 'image/png'))
      return new Uint8Array(await blob.arrayBuffer())
    }
    const summary = await window.rovai.memberAvatars.save({
      sourcePng: await png(512, ${JSON.stringify(sourceColor)}),
      iconPng: await png(192, ${JSON.stringify(iconColor)}),
      sourceWidth: 512,
      sourceHeight: 512,
      crop: { centerX: 0.5, centerY: 0.5, size: 0.72 }
    })
    return summary.avatarRef
  })()`, true)
}

async function simulateV24AvatarSchema({ piAgentId, managedAgentId }) {
  const sql = `
    DROP TRIGGER IF EXISTS agent_profile_presence_insert_guard;
    DROP TRIGGER IF EXISTS agent_profile_presence_update_guard;
    UPDATE agent_profile
    SET avatar_ref = NULL
    WHERE id = ${sqlLiteral(piAgentId)};
    UPDATE agent_profile
    SET profile_status = 'archived', archived_at = datetime('now')
    WHERE id = ${sqlLiteral(managedAgentId)};
    DELETE FROM schema_migration WHERE version IN (25, 26);
    UPDATE agent_profile
    SET selected_runtime_adapter_kind = NULL,
        default_runtime_installation_id = NULL,
        default_model_selection_json = NULL,
        default_permission_config_json = NULL;
    UPDATE conversation
    SET native_adapter_installation_id = NULL,
        native_session_id = NULL,
        native_binding_compatibility_digest = NULL;
    UPDATE agent_run SET runtime_installation_id = NULL;
    DELETE FROM native_session_resume_attempt;
    DELETE FROM adapter_capability_snapshot;
    DELETE FROM adapter_probe_attempt;
    DELETE FROM adapter_relocation_audit;
    DELETE FROM runtime_executable_identity;
    DELETE FROM adapter_installation;
    INSERT INTO adapter_installation(
      id, adapter_kind, executable_path, command_name,
      installation_class, source, auth_scope, enabled,
      generation, path_state, version, created_at, updated_at
    ) VALUES (
      'adapter-avatar-accept', 'codex-cli', ${sqlLiteral(acceptanceExecutablePath)}, 'codex',
      'managed_default', 'known_location', 'default', 1,
      1, 'valid', 1, datetime('now'), datetime('now')
    );
    INSERT INTO adapter_capability_snapshot(
      installation_id, reported_version, executable_fingerprint,
      authentication_status, probe_status, permission_schema_version,
      permission_schema_digest, capabilities_json, protocols_json,
      model_catalog_json, permission_options_json, observed_at,
      last_attempted_at, last_successful_probe_at, stale_at, last_error,
      native_session_compatibility_key
    ) VALUES (
      'adapter-avatar-accept', 'acceptance', ${sqlLiteral(acceptanceExecutableFingerprint)},
      'authenticated', 'ready', 1, 'sha256:acceptance-permissions', '[]', '[]',
      ${sqlLiteral(acceptanceModelCatalog)}, ${sqlLiteral(acceptancePermissionOptions)},
      datetime('now'), datetime('now'), datetime('now'), NULL, NULL,
      'codex-app-server-v2'
    );
    UPDATE agent_profile
    SET selected_runtime_adapter_kind = 'codex-cli',
        default_runtime_installation_id = 'adapter-avatar-accept',
        default_model_selection_json = '{"mode":"runtime_default"}',
        default_permission_config_json =
          '{"adapterKind":"codex-cli","schemaVersion":1,"values":{"sandbox_mode":"workspace-write","approval_policy":"on-request"}}'
    WHERE id = ${sqlLiteral(managedAgentId)};
  `
  await runProcess('/usr/bin/sqlite3', [databasePath, sql])
}

async function restoreAcceptanceRuntimeSnapshot() {
  const sql = `
    UPDATE adapter_capability_snapshot
    SET reported_version = 'acceptance',
        executable_fingerprint = ${sqlLiteral(acceptanceExecutableFingerprint)},
        authentication_status = 'authenticated',
        probe_status = 'ready',
        permission_schema_version = 1,
        permission_schema_digest = 'sha256:acceptance-permissions',
        capabilities_json = '[]',
        protocols_json = '[]',
        model_catalog_json = ${sqlLiteral(acceptanceModelCatalog)},
        permission_options_json = ${sqlLiteral(acceptancePermissionOptions)},
        observed_at = datetime('now'),
        last_attempted_at = datetime('now'),
        last_successful_probe_at = datetime('now'),
        stale_at = NULL,
        last_error = NULL,
        native_session_compatibility_key = 'codex-app-server-v2'
    WHERE installation_id = 'adapter-avatar-accept';
  `
  await runProcess('/usr/bin/sqlite3', [databasePath, sql])
}

async function setPresence(cdp, agentId, presence) {
  const profile = await request(cdp, 'members.get', { agentId })
  const result = await request(cdp, 'members.presence.set', {
    commandId: crypto.randomUUID(),
    command: { agentId, expectedVersion: profile.version, presence }
  })
  assert(result.status === 'applied',
    `Could not set ${agentId} presence to ${presence}: ${JSON.stringify(result)}`)
}

async function openNewConversation(cdp) {
  const opened = await evaluate(cdp, `(() => {
    const button = document.querySelector('.unified-sidebar button[aria-label="新对话"]')
    if (!button || button.disabled) return false
    button.click()
    return true
  })()`)
  assert(opened, 'Could not open New Conversation from global navigation')
  await waitForSelector(cdp, '.new-camp-dialog', 30_000)
}

async function openMemberPicker(cdp) {
  await mouseClick(cdp, '.new-camp-dialog .member-trigger')
  await waitForSelector(cdp, '.new-camp-member-grid')
}

async function openMembers(cdp) {
  const opened = await evaluate(cdp, `(() => {
    const button = document.querySelector('.unified-sidebar button[aria-label="队员"]')
    if (!button || button.disabled) return false
    button.click()
    return true
  })()`)
  assert(opened, 'Could not open Members from global navigation')
  await waitForSelector(cdp, '.members-view', 30_000)
}

async function reloadRenderer(cdp) {
  await cdp.send('Page.reload', { ignoreCache: true })
  await waitForExpression(cdp,
    `Boolean(window.rovai && document.querySelector('.app-shell'))`, 45_000)
  await waitForExpression(cdp,
    `Boolean(document.querySelector('.unified-sidebar button[aria-label="队员"]:not(:disabled)'))`,
    45_000)
}

async function selectMember(cdp, displayName) {
  const selected = await evaluate(cdp, `(() => {
    const button = [...document.querySelectorAll('.member-sidebar-select')]
      .find((candidate) => candidate.querySelector('strong')?.textContent === ${JSON.stringify(displayName)})
    if (!button) return false
    button.click()
    return true
  })()`)
  assert(selected, `Could not select member ${displayName}`)
  await waitForExpression(cdp,
    `document.querySelector('${ACTIVE_MEMBER} .member-profile-title h1')?.textContent === ${JSON.stringify(displayName)}`)
}

async function openCreateEditor(cdp) {
  await mouseClick(cdp, '.member-sidebar-actions button[aria-label="选择添加方式"]')
  await waitForSelector(cdp, '.member-editor-menu')
  await mouseClick(cdp, '.member-editor-menu-item', '手动创建')
  await waitForSelector(cdp, `${ACTIVE_MEMBER} .member-identity-form button[aria-label="创建队员"]`)
}

async function replaceIdentityInput(cdp, label, value) {
  const changed = await evaluate(cdp, `(() => {
    const field = [...document.querySelectorAll('${ACTIVE_MEMBER} .member-identity-form label')]
      .find((candidate) => candidate.childNodes[0]?.textContent?.trim() === ${JSON.stringify(label)})
    const input = field?.querySelector('input')
    if (!input) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    setter?.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  })()`)
  assert(changed, `Could not edit field ${label}`)
  await waitForExpression(cdp,
    `[...document.querySelectorAll('${ACTIVE_MEMBER} .member-identity-form label')]
      .find((candidate) => candidate.childNodes[0]?.textContent?.trim() === ${JSON.stringify(label)})
      ?.querySelector('input')?.value === ${JSON.stringify(value)}`)
}

async function waitForText(cdp, selector, text) {
  await waitForExpression(cdp, `[...document.querySelectorAll(${JSON.stringify(selector)})]
    .some((node) => node.textContent?.includes(${JSON.stringify(text)}))`, 30_000)
}

async function assertNoHorizontalOverflow(cdp, context) {
  const state = await evaluate(cdp, `({
    documentOverflow: document.documentElement.scrollWidth > window.innerWidth,
    surfaces: [...document.querySelectorAll('.content, .members-view, .member-detail-scroll')]
      .filter((node) => node.scrollWidth > node.clientWidth + 1)
      .map((node) => ({ className: node.className, scrollWidth: node.scrollWidth, clientWidth: node.clientWidth }))
  })`)
  assert(
    !state.documentOverflow && state.surfaces.length === 0,
    `${context} has horizontal overflow: ${JSON.stringify(state)}`
  )
}

async function assertCreatePageFits(cdp, context) {
  const state = await evaluate(cdp, `(() => {
    const form = document.querySelector('${ACTIVE_MEMBER} .member-identity-form')
    const create = form?.querySelector('button[aria-label="创建队员"]')
    const createRect = create?.getBoundingClientRect()
    return {
      exists: Boolean(form && create),
      title: document.querySelector('${ACTIVE_MEMBER} .member-profile-title h1')?.textContent?.trim(),
      horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
      createVisible: Boolean(create
        && !create.disabled
        && create.getClientRects().length > 0
        && createRect
        && createRect.left >= 0
        && createRect.right <= window.innerWidth),
      presetCards: document.querySelectorAll('.member-preset-card, .avatar-picker-presets').length
    }
  })()`)
  assert(
    state.exists
      && state.title === '新增队员'
      && !state.horizontalOverflow
      && state.createVisible
      && state.presetCards === 0,
    `${context} has inaccessible or overflowing create actions: ${JSON.stringify(state)}`
  )
}

function managedAssetDirectory(avatarRef) {
  assert(typeof avatarRef === 'string', 'Managed avatar reference was unavailable')
  const assetId = avatarRef.split('/').at(-1)
  return join(dataDir, 'member-avatars', assetId)
}

async function assertPrivateAssetDirectory(directory) {
  for (const file of ['source.png', 'icon-192.png', 'manifest.json']) {
    await access(join(directory, file))
  }
  if (process.platform !== 'win32') {
    assert(((await stat(directory)).mode & 0o777) === 0o700,
      `Managed asset directory is not mode 0700: ${directory}`)
    for (const file of ['source.png', 'icon-192.png', 'manifest.json']) {
      assert(((await stat(join(directory, file))).mode & 0o777) === 0o600,
        `Managed avatar file is not mode 0600: ${join(directory, file)}`)
    }
  }
  const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
  assert(manifest.schemaVersion === 1, 'Managed avatar manifest schema is invalid')
}

async function waitForProfile(cdp, agentId, predicate, timeoutMs = 30_000) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    const profile = await request(cdp, 'members.get', { agentId })
    if (predicate(profile)) return profile
    await wait(100)
  }
  throw new Error(`AgentProfile ${agentId} did not reach the expected state`)
}

async function request(cdp, method, params = {}) {
  return evaluate(
    cdp,
    `window.rovai.request(${JSON.stringify(method)}, ${JSON.stringify(params)})`,
    true
  )
}

async function setTheme(cdp, preference) {
  await evaluate(
    cdp,
    `window.rovai.appearance.setPreference(${JSON.stringify(preference)})`,
    true
  )
  const expectedTheme = preference === 'night' ? 'night' : 'day'
  await waitForExpression(cdp,
    `document.documentElement.dataset.theme === ${JSON.stringify(expectedTheme)}`)
}

async function launchApp(port, width, height) {
  const stderr = []
  const launcher = spawn('/usr/bin/open', [
    '-na',
    appPath,
    '--args',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${dataDir}`
  ], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'pipe']
  })
  launcher.stderr.on('data', (chunk) => stderr.push(String(chunk)))
  const target = await waitForTarget(port, stderr)
  const cdp = await connectCdp(target.webSocketDebuggerUrl)
  await cdp.send('Page.enable')
  await cdp.send('Page.bringToFront')
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false
  })
  await waitForExpression(cdp,
    `Boolean(window.rovai && document.querySelector('.app-shell'))`, 45_000)
  await waitForExpression(cdp,
    `Boolean(document.querySelector('.unified-sidebar button[aria-label="队员"]:not(:disabled)'))`,
    45_000)
  return { cdp, port, stderr }
}

async function closeApp(running) {
  try {
    await Promise.race([running.cdp.send('Browser.close'), wait(1_000)])
  } catch {
    // The isolated App may already have exited.
  }
  running.cdp.close()
  const startedAt = Date.now()
  while (Date.now() - startedAt < 5_000) {
    try {
      await fetch(`http://127.0.0.1:${running.port}/json`)
    } catch {
      return
    }
    await wait(100)
  }
  throw new Error(`Isolated packaged App did not close on debug port ${running.port}`)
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
  await waitForExpression(
    cdp,
    `Boolean(document.querySelector(${JSON.stringify(selector)}))`,
    timeoutMs
  )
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

async function mouseClick(cdp, selector, text = null) {
  const point = await evaluate(cdp, `(() => {
    const candidates = [...document.querySelectorAll(${JSON.stringify(selector)})]
    const element = ${text === null
      ? 'candidates[0]'
      : `candidates.find((candidate) => candidate.textContent?.includes(${JSON.stringify(text)}))`}
    if (!element || element.disabled) return null
    element.scrollIntoView({ block: 'center', inline: 'center' })
    const rect = element.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  assert(point, `Could not click ${selector}${text ? ` containing ${text}` : ''}`)
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: point.x,
    y: point.y,
    button: 'left',
    clickCount: 1
  })
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: point.x,
    y: point.y,
    button: 'left',
    clickCount: 1
  })
}

async function openMemberMenuAction(cdp, label) {
  await mouseClick(cdp, `${ACTIVE_MEMBER} .member-profile-tools button`)
  await waitForSelector(cdp, '.member-editor-menu')
  await mouseClick(cdp, '.member-editor-menu-item', label)
}

async function waitForTarget(port, stderr) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < 20_000) {
    try {
      const targets = await fetch(`http://127.0.0.1:${port}/json`)
        .then((response) => response.json())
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
    for (const request of pending.values()) {
      request.reject(new Error('CDP connection closed'))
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

function sqlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function wait(milliseconds) {
  return new Promise((resolveWait) => setTimeout(resolveWait, milliseconds))
}

function runProcess(command, args) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const stdout = []
    const stderr = []
    child.stdout.on('data', (chunk) => stdout.push(String(chunk)))
    child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
    child.once('error', rejectRun)
    child.once('close', (code, signal) => {
      if (code === 0) resolveRun(stdout.join(''))
      else rejectRun(
        new Error(`${command} exited with ${code ?? signal}: ${stderr.join('')}`)
      )
    })
  })
}
