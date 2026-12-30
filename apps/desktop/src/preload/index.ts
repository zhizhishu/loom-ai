// rakazo@51ff52e infra/updater/src/updater-logic.ts:106-119 (default-off interval), structural comparison; PiBot@6741737 web/src/ClientUpdateSection.tsx:105,218 / ClientUpdateProvider.tsx:134,147-155, structural comparison; label 「自动检查更新」: 无参考，按用户定.
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { createCloseTabShortcutHandler } from '../shared/close-tab-shortcut'
import { createWindowCloseApi } from './window-close-api'
import type { DesktopLoomApi } from './workbench-api'
import type { QuickAskFloatBridge } from './global'
import type { QuickAskShortcutBridge } from '../main/quick-ask-shortcut'
import {
  APP_PREPARE_QUIT_CHANNEL,
  type AppQuitPreparationResponse
} from '../shared/app-lifecycle'
import type {
  AppearancePreferences,
  AppearanceSnapshot,
  AppUpdateSnapshot,
  ChannelSettingsSnapshot,
  CoreEvent,
  CoreMethod,
  ExecutionWebSettingsSnapshot,
  ExecutionConsolePlacement,
  InterfaceLanguagePreference,
  RestorableLocation,
  SettingsSection,
  StartupLocationMode,
  NavigationPin,
  NavigationPreferencesSnapshot,
  LoomRequestTransport,
  SupervisorSnapshot,
  ThemePreference
} from '@contracts'

let appQuitPreparationListener: (() => void | Promise<void>) | null = null

ipcRenderer.on(APP_PREPARE_QUIT_CHANNEL, (event) => {
  const port = event.ports[0]
  if (!port) return
  void (async () => {
    let response: AppQuitPreparationResponse
    try {
      await appQuitPreparationListener?.()
      response = { status: 'prepared' }
    } catch (error) {
      response = {
        status: 'failed',
        message: error instanceof Error ? error.message : String(error)
      }
    }
    try {
      port.postMessage(response)
    } finally {
      port.close()
    }
  })().catch(() => {
    port.close()
  })
})

async function invokeHostWeb<T>(operation: string, input?: unknown): Promise<T> {
  const transport = await ipcRenderer.invoke('loom:host-web', operation, input) as LoomRequestTransport<T>
  // Reuse the cloneable failure envelope: throwing in Main would prepend the
  // Electron remote-method exception and discard the domain error fields.
  if (transport.kind === 'failure') return Promise.reject(transport.failure)
  return transport.value
}

async function invokeWorkbench<T>(operation: string, input: object = {}): Promise<T> {
  const result = await ipcRenderer.invoke('loom:workbench', operation, input) as
    { ok: true; value: T } | { ok: false; code: string }
  if (!result.ok) return Promise.reject({ code: result.code })
  return result.value
}

const api: DesktopLoomApi & { quickAskShortcut: QuickAskShortcutBridge; quickAskFloat: QuickAskFloatBridge } = {
  workbench: {
    catalog: threadId => invokeWorkbench('catalog', { threadId }),
    preview: (sourceId, expectedDigest, threadId) => invokeWorkbench('preview', { sourceId, expectedDigest, threadId }),
    importMcp: (sourceId, expectedDigest, expectedConfigDigest, threadId) => invokeWorkbench('importMcp', { sourceId, expectedDigest, expectedConfigDigest, threadId }),
    computerNodes: () => invokeWorkbench('computerNodes'),
    sharing: {
      sharedNodes: () => invokeWorkbench('sharedComputerNodes'),
      list: nodeId => invokeWorkbench('sharesList', { nodeId }),
      // The fixed node id wins over anything the caller's object might carry.
      create: (nodeId, input) => invokeWorkbench('sharesCreate', { ...input, nodeId }),
      revoke: (nodeId, grantId) => invokeWorkbench('sharesRevoke', { nodeId, grantId })
    },
    computer: {
      agents: {
        list: nodeId => invokeWorkbench('agentsList', nodeId ? { nodeId } : {}),
        grant: input => invokeWorkbench('agentsGrant', input),
        revoke: (grantId, nodeId) => invokeWorkbench('agentsRevoke', nodeId ? { grantId, nodeId } : { grantId }),
        modeStatus: (assistantId, nodeId) => invokeWorkbench('agentModeStatus', nodeId ? { assistantId, nodeId } : { assistantId }),
        setMode: (assistantId, mode, nodeId) => invokeWorkbench('agentSetMode', nodeId ? { assistantId, mode, nodeId } : { assistantId, mode }),
        approvalsList: assistantId => invokeWorkbench('agentApprovalsList', { assistantId }),
        decideApproval: (approvalId, decision, scope = 'once', digest) => invokeWorkbench('agentDecideApproval', { approvalId, decision, scope, digest })
      },
      status: nodeId => invokeWorkbench('status', { nodeId }),
      startView: (deviceId, nodeId) => invokeWorkbench('startView', { deviceId, nodeId }),
      frame: (viewId, nodeId) => invokeWorkbench('frame', { viewId, nodeId }),
      acquire: (viewId, deviceId, nodeId) => invokeWorkbench('acquire', { viewId, deviceId, nodeId }),
      heartbeat: (identity, nodeId) => invokeWorkbench('heartbeat', { ...identity, nodeId }),
      release: (identity, nodeId) => invokeWorkbench('release', { ...identity, nodeId }),
      stop: (viewId, nodeId) => invokeWorkbench('stop', { viewId, nodeId }),
      input: (identity, seq, event, nodeId) => invokeWorkbench('input', { ...identity, seq, event, nodeId })
    }
  },
  shortcuts: {
    setTasksEnabled: (enabled) => ipcRenderer.invoke('loom:shortcuts-tasks-enabled', enabled),
    get: () => ipcRenderer.invoke('loom:shortcuts-get'),
    save: input => ipcRenderer.invoke('loom:shortcuts-save', input),
    setRecording: recording => ipcRenderer.invoke('loom:shortcuts-recording', recording),
    onChanged(listener) {
      const handler = (_event: Electron.IpcRendererEvent, snapshot: import('@contracts').ShortcutPreferencesSnapshot): void => listener(snapshot)
      ipcRenderer.on('loom:shortcuts-changed', handler)
      return () => ipcRenderer.removeListener('loom:shortcuts-changed', handler)
    },
    onMouseSide(listener) {
      const handler = (_event: Electron.IpcRendererEvent, side: import('@contracts').ShortcutMouseSide): void => listener(side)
      ipcRenderer.on('loom:shortcut-mouse', handler)
      return () => ipcRenderer.removeListener('loom:shortcut-mouse', handler)
    }
  },
  windowClose: createWindowCloseApi(ipcRenderer, process.platform),
  // Only the fixed no-argument QuickAsk request channel; no native shortcut or global input API is exposed.
  quickAskShortcut: {
    get: () => ipcRenderer.invoke('loom:quick-ask-shortcut-get'),
    setEnabled: (enabled) => {
      if (typeof enabled !== 'boolean') return Promise.reject(new Error('Invalid quick-ask shortcut preference'))
      return ipcRenderer.invoke('loom:quick-ask-shortcut-set', enabled)
    },
    onRequested(listener) {
      const handler = (): void => listener()
      ipcRenderer.on('loom:quick-ask-open', handler)
      return () => ipcRenderer.removeListener('loom:quick-ask-open', handler)
    }
  } satisfies QuickAskShortcutBridge,
  quickAskFloat: {
    get: () => ipcRenderer.invoke('loom:quick-ask-float-get'),
    setEnabled: (enabled) => {
      if (typeof enabled !== 'boolean') return Promise.reject(new Error('Invalid quick-ask float preference'))
      return ipcRenderer.invoke('loom:quick-ask-float-set', enabled)
    }
  } satisfies QuickAskFloatBridge,
  hostWeb: {
    loginTicket: () => invokeHostWeb('loginTicket'),
    token: () => invokeHostWeb('token'),
    status: () => invokeHostWeb('status'),
    start: (input) => invokeHostWeb('start', input),
    stop: () => invokeHostWeb('stop'),
    rotate: () => invokeHostWeb('rotate')
  },
  // Main answers with its own `{ok,value}` / `{ok,code}` envelope, so the result
  // crosses the bridge as data instead of a rejected promise.
  remoteHost: {
    list: () => ipcRenderer.invoke('loom:remote-hosts', 'list'),
    add: (input: { address: string; label?: string }) => ipcRenderer.invoke('loom:remote-hosts', 'add', input),
    remove: (input: { id: string }) => ipcRenderer.invoke('loom:remote-hosts', 'remove', input),
    open: (input: { id: string }) => ipcRenderer.invoke('loom:remote-hosts', 'open', input)
  },
  nodes: {
    list: () => ipcRenderer.invoke('loom:nodes', 'list'),
    pair: () => ipcRenderer.invoke('loom:nodes', 'pair'),
    revoke: (nodeId: string) => ipcRenderer.invoke('loom:nodes', 'revoke', { nodeId }),
    output: (runId: string, from: number) => ipcRenderer.invoke('loom:nodes', 'output', { runId, from })
  },
  // T7 项目树：固定通道 + 固定操作，渲染进程给不出 URL，也拿不到任何凭据。
  workspaceFiles: (input: { threadId: string; relative?: string }) => ipcRenderer.invoke('loom:workspace-files', input),
  async request<T>(method: CoreMethod, params?: unknown): Promise<T> {
    const transport = await ipcRenderer.invoke(
      'loom:request',
      method,
      params
    ) as LoomRequestTransport<T>
    if (transport.kind === 'failure') {
      // contextBridge drops custom Error properties; keep the rejection cloneable.
      // Any Error instance must be constructed after the Renderer receives it.
      return Promise.reject(transport.failure)
    }
    return transport.value
  },
  onEvent(listener: (event: CoreEvent) => void): () => void {
    const handler = (_event: Electron.IpcRendererEvent, value: CoreEvent): void => listener(value)
    ipcRenderer.on('loom:event', handler)
    return () => ipcRenderer.removeListener('loom:event', handler)
  },
  appLifecycle: {
    onPrepareQuit(listener) {
      appQuitPreparationListener = listener
      return () => {
        if (appQuitPreparationListener === listener) appQuitPreparationListener = null
      }
    }
  },
  supervisor: {
    getSnapshot() {
      return ipcRenderer.invoke('loom:supervisor-get-snapshot') as Promise<SupervisorSnapshot>
    },
    retryFullCore() {
      return ipcRenderer.invoke('loom:supervisor-retry') as Promise<SupervisorSnapshot>
    },
    onChanged(listener: (snapshot: SupervisorSnapshot) => void): () => void {
      const handler = (
        _event: Electron.IpcRendererEvent,
        snapshot: SupervisorSnapshot
      ): void => listener(snapshot)
      ipcRenderer.on('loom:supervisor-changed', handler)
      return () => ipcRenderer.removeListener('loom:supervisor-changed', handler)
    }
  },
  userAutomation: {
    onOpenThread(listener) {
      const handler = (
        _event: Electron.IpcRendererEvent,
        request: { threadId: string }
      ): void => listener(request)
      ipcRenderer.on('loom:user-automation-open-camp', handler)
      return () => ipcRenderer.removeListener('loom:user-automation-open-camp', handler)
    }
  },
  appearance: {
    get() {
      return ipcRenderer.invoke('loom:appearance-get') as Promise<AppearanceSnapshot>
    },
    setPreference(preference: ThemePreference) {
      return ipcRenderer.invoke('loom:appearance-set', preference) as Promise<AppearanceSnapshot>
    },
    updatePreferences(preferences: Partial<AppearancePreferences>) {
      return ipcRenderer.invoke('loom:appearance-update', preferences) as Promise<AppearanceSnapshot>
    },
    onChanged(listener: (snapshot: AppearanceSnapshot) => void): () => void {
      const handler = (
        _event: Electron.IpcRendererEvent,
        value: AppearanceSnapshot
      ): void => listener(value)
      ipcRenderer.on('loom:appearance-changed', handler)
      return () => ipcRenderer.removeListener('loom:appearance-changed', handler)
    }
  },
  appUpdates: {
    setAutoCheck(enabled: boolean) {
      return ipcRenderer.invoke('loom:app-updates-set-auto-check', enabled)
    },
    get() {
      return ipcRenderer.invoke('loom:app-updates-get')
    },
    check() {
      return ipcRenderer.invoke('loom:app-updates-check')
    },
    download() {
      return ipcRenderer.invoke('loom:app-updates-download')
    },
    install() {
      return ipcRenderer.invoke('loom:app-updates-install')
    },
    dismissPrompt(promptId: string) {
      return ipcRenderer.invoke('loom:app-updates-dismiss-prompt', promptId)
    },
    onChanged(listener: (snapshot: AppUpdateSnapshot) => void): () => void {
      const handler = (
        _event: Electron.IpcRendererEvent,
        value: AppUpdateSnapshot
      ): void => listener(value)
      ipcRenderer.on('loom:app-updates-changed', handler)
      return () => ipcRenderer.removeListener('loom:app-updates-changed', handler)
    }
  },
  desktopSession: {
    getStartupSnapshot() {
      return ipcRenderer.invoke('loom:desktop-session-get-startup')
    },
    getInterfaceLanguage() {
      return ipcRenderer.invoke('loom:desktop-session-get-interface-language')
    },
    commitRestorableLocation(location: RestorableLocation) {
      return ipcRenderer.invoke('loom:desktop-session-commit-location', location)
    }
  },
  currentUserProfile: {
    get: () => ipcRenderer.invoke('loom:current-user-profile-get'),
    save: (profile) => ipcRenderer.invoke('loom:current-user-profile-save', profile)
  },
  generalPreferences: {
    get() {
      return ipcRenderer.invoke('loom:general-preferences-get')
    },
    getInterfaceLanguage() {
      return ipcRenderer.invoke('loom:desktop-session-get-interface-language')
    },
    onInterfaceLanguageChanged(listener) {
      const handler = (_event: Electron.IpcRendererEvent, snapshot: import('@contracts').InterfaceLanguageSnapshot): void => listener(snapshot)
      ipcRenderer.on('loom:interface-language-changed', handler)
      return () => ipcRenderer.removeListener('loom:interface-language-changed', handler)
    },
    setInterfaceLanguagePreference(preference: InterfaceLanguagePreference) {
      return ipcRenderer.invoke('loom:general-preferences-set-language', preference)
    },
    setStartupLocationMode(mode: StartupLocationMode) {
      return ipcRenderer.invoke('loom:general-preferences-set-startup', mode)
    },
    setLastSettingsSection(section: SettingsSection) {
      return ipcRenderer.invoke('loom:general-preferences-set-section', section)
    },
    setExecutionConsolePlacement(placement: ExecutionConsolePlacement) {
      return ipcRenderer.invoke('loom:general-preferences-set-execution-placement', placement)
    },
    setNewConversationTeam(teamId, enableOneClick = false) {
      return ipcRenderer.invoke('loom:general-preferences-set-team', teamId, enableOneClick)
    },
    setNewConversationDefaults(defaults, enableOneClick = false) {
      return ipcRenderer.invoke('loom:general-preferences-set-new-conversation-defaults', defaults, enableOneClick)
    },
    setOneClickNewConversationEnabled(enabled: boolean) {
      return ipcRenderer.invoke('loom:general-preferences-set-one-click-new-conversation', enabled)
    },
    setOwnerPermission(key: string, value: string) {
      return ipcRenderer.invoke('loom:general-preferences-set-owner-permission', key, value)
    },
    setWorldMapEnabled(enabled: boolean) {
      return ipcRenderer.invoke('loom:general-preferences-set-world-map', enabled)
    },
    invalidateNewConversationDefaults(expected) {
      return ipcRenderer.invoke('loom:general-preferences-invalidate-new-conversation-defaults', expected)
    }
  },
  channels: {
    get() {
      return ipcRenderer.invoke('loom:channels-get') as Promise<ChannelSettingsSnapshot>
    },
    getExecutionWebSettings() {
      return ipcRenderer.invoke('loom:execution-web-settings-get') as Promise<ExecutionWebSettingsSnapshot>
    },
    setExecutionWebSettings(settings) {
      return ipcRenderer.invoke('loom:execution-web-settings-set', settings)
    },
    connect(kind) {
      return ipcRenderer.invoke('loom:channels-connect', kind)
    },
    disconnect(kind) {
      return ipcRenderer.invoke('loom:channels-disconnect', kind)
    },
    publishMemberBot(agentId, kind) {
      return ipcRenderer.invoke('loom:channels-publish-member-bot', agentId, kind)
    },
    retryMemberBot(agentId, kind) {
      return ipcRenderer.invoke('loom:channels-retry-member-bot', agentId, kind)
    },
    selectPublicationApprover(agentId, userId, kind) {
      return ipcRenderer.invoke(
        'loom:channels-select-publication-approver',
        agentId,
        userId,
        kind
      )
    },
    cancelQrAttempt(attemptId) {
      return ipcRenderer.invoke('loom:channels-cancel-qr', attemptId)
    },
    setLoginViewBounds(attemptId, bounds) {
      return ipcRenderer.invoke('loom:channels-login-view-bounds', attemptId, bounds)
    },
    refreshLoginQr(attemptId) {
      return ipcRenderer.invoke('loom:channels-refresh-login-qr', attemptId)
    },
    onChanged(listener) {
      const handler = (
        _event: Electron.IpcRendererEvent,
        value: ChannelSettingsSnapshot
      ): void => listener(value)
      ipcRenderer.on('loom:channels-changed', handler)
      return () => ipcRenderer.removeListener('loom:channels-changed', handler)
    },
    onExecutionWebSettingsChanged(listener) {
      const handler = (
        _event: Electron.IpcRendererEvent,
        value: ExecutionWebSettingsSnapshot
      ): void => listener(value)
      ipcRenderer.on('loom:execution-web-settings-changed', handler)
      return () => ipcRenderer.removeListener('loom:execution-web-settings-changed', handler)
    }
  },
  onboarding: {
    get() {
      return ipcRenderer.invoke('loom:onboarding-get')
    },
    showWelcome() {
      return ipcRenderer.invoke('loom:onboarding-show-welcome')
    },
    completeWelcome() {
      return ipcRenderer.invoke('loom:onboarding-complete-welcome')
    },
    setRuntimeSelection(selection) {
      return ipcRenderer.invoke('loom:onboarding-set-runtime-selection', selection)
    },
    deferRuntimeSetup() {
      return ipcRenderer.invoke('loom:onboarding-defer-runtime')
    },
    beginProvisioning(selection, runtimePermissions, interfaceLanguage) {
      return ipcRenderer.invoke(
        'loom:onboarding-begin-provisioning',
        selection,
        runtimePermissions,
        interfaceLanguage
      )
    },
    recordProvisionedMember(agentId, version) {
      return ipcRenderer.invoke('loom:onboarding-record-member', agentId, version)
    },
    recordProvisionedRuntime(version) {
      return ipcRenderer.invoke('loom:onboarding-record-runtime', version)
    },
    prepareRuntimeCopies(targets) {
      return ipcRenderer.invoke('loom:onboarding-prepare-runtime-copies', targets)
    },
    recordRuntimeCopy(agentId, commandId, outcome) {
      return ipcRenderer.invoke('loom:onboarding-record-runtime-copy', agentId, commandId, outcome)
    },
    recordProvisionedThread(threadId) {
      return ipcRenderer.invoke('loom:onboarding-record-camp', threadId)
    },
    complete() {
      return ipcRenderer.invoke('loom:onboarding-complete')
    }
  },
  windowControls: {
    onNavigationRequested(listener) {
      const handler = (_event: Electron.IpcRendererEvent, direction: unknown): void => {
        if (direction === 'back' || direction === 'forward') listener(direction)
      }
      ipcRenderer.on('loom:navigation-requested', handler)
      return () => ipcRenderer.removeListener('loom:navigation-requested', handler)
    },
    onCloseTabRequested: createCloseTabShortcutHandler(ipcRenderer),
    getResetCapability() {
      return ipcRenderer.invoke('loom:window-reset-capability')
    },
    resetBounds() {
      return ipcRenderer.invoke('loom:window-reset-bounds')
    },
    popupApplicationMenu(request) {
      return ipcRenderer.invoke('loom:window-application-menu-popup', request) as Promise<boolean>
    },
    onPageZoomChanged(listener) {
      const handler = (_event: Electron.IpcRendererEvent, percentage: unknown): void => {
        if (typeof percentage === 'number' && Number.isFinite(percentage)) listener(percentage)
      }
      ipcRenderer.on('loom:page-zoom-changed', handler)
      return () => ipcRenderer.removeListener('loom:page-zoom-changed', handler)
    }
  },
  navigationPreferences: {
    registerProjects(paths, completeLegacy = false) {
      return ipcRenderer.invoke('loom:navigation-preferences-register-projects', paths, completeLegacy)
    },
    setThreadReadState(threadId, state) {
      return ipcRenderer.invoke('loom:navigation-preferences-set-thread-read-state', threadId, state)
    },
    onChanged(listener) {
      const handler = (_event: Electron.IpcRendererEvent, snapshot: NavigationPreferencesSnapshot): void => listener(snapshot)
      ipcRenderer.on('loom:navigation-preferences-changed', handler)
      return () => ipcRenderer.removeListener('loom:navigation-preferences-changed', handler)
    },
    get() {
      return ipcRenderer.invoke('loom:navigation-preferences-get') as Promise<NavigationPreferencesSnapshot>
    },
    replacePins(pins: NavigationPin[]) {
      return ipcRenderer.invoke('loom:navigation-preferences-replace-pins', pins) as Promise<NavigationPreferencesSnapshot>
    },
    setProjectName(targetKey: string, name: string | null) {
      return ipcRenderer.invoke(
        'loom:navigation-preferences-set-project-name',
        targetKey,
        name
      ) as Promise<NavigationPreferencesSnapshot>
    },
    removeProject(targetKey: string, relatedThreadIds: string[]) {
      return ipcRenderer.invoke(
        'loom:navigation-preferences-remove-project',
        targetKey,
        relatedThreadIds
      ) as Promise<NavigationPreferencesSnapshot>
    },
    restoreProject(targetKey: string) {
      return ipcRenderer.invoke(
        'loom:navigation-preferences-restore-project',
        targetKey
      ) as Promise<NavigationPreferencesSnapshot>
    }
  },
  memberAvatars: {
    selectSource() {
      return ipcRenderer.invoke('loom:member-avatar-select-source')
    },
    save(input) {
      return ipcRenderer.invoke('loom:member-avatar-save', input)
    },
    read(avatarRef, rendition) {
      return ipcRenderer.invoke('loom:member-avatar-read', avatarRef, rendition)
    }
  },
  composerAttachments: {
    async preparePastedText(threadId, file) {
      if (file.size > 25 * 1024 * 1024) throw new Error('附件无效或超过 25 MiB。')
      return ipcRenderer.invoke(
        'loom:composer-attachment-prepare-pasted-text',
        threadId,
        file.name,
        new Uint8Array(await file.arrayBuffer())
      )
    },
    removePastedText(threadId, attachmentRefId) {
      return ipcRenderer.invoke('loom:composer-attachment-remove-pasted-text', threadId, attachmentRefId)
    },
    async prepare(threadId, expectedRevision, file) {
      const sourcePath = webUtils.getPathForFile(file)
      if (sourcePath) {
        return ipcRenderer.invoke(
          'loom:composer-attachment-prepare-path',
          threadId,
          expectedRevision,
          sourcePath,
          file.name,
          file.type || null
        )
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      return ipcRenderer.invoke(
        'loom:composer-attachment-prepare-bytes',
        threadId,
        expectedRevision,
        file.name,
        file.type || null,
        bytes
      )
    },
    preview(locator) {
      return ipcRenderer.invoke('loom:composer-attachment-preview', locator)
    },
    restore(threadId, attachments) {
      return ipcRenderer.invoke('loom:composer-attachment-restore', threadId, attachments)
    },
    discard(threadId, attachmentRefIds) {
      return ipcRenderer.invoke(
        'loom:composer-attachment-discard',
        threadId,
        attachmentRefIds
      )
    },
    location(locator) {
      return ipcRenderer.invoke('loom:composer-attachment-location', locator)
    }
  },
  missionAttachments: {
    async create(commandId, command, attachments) {
      return ipcRenderer.invoke(
        'loom:mission-create-with-attachments',
        commandId,
        command,
        await Promise.all(attachments.map(async ({ id, file }) => {
          const sourcePath = webUtils.getPathForFile(file)
          return sourcePath
            ? { id, sourcePath, displayName: file.name, mediaType: file.type || null }
            : { id, bytes: new Uint8Array(await file.arrayBuffer()), displayName: file.name, mediaType: file.type || null }
        }))
      )
    },
    async update(commandId, command, keepAttachmentIds, attachments) {
      return ipcRenderer.invoke(
        'loom:mission-update-with-attachments',
        commandId,
        command,
        keepAttachmentIds,
        await Promise.all(attachments.map(async ({ id, file }) => {
          const sourcePath = webUtils.getPathForFile(file)
          return sourcePath
            ? { id, sourcePath, displayName: file.name, mediaType: file.type || null }
            : { id, bytes: new Uint8Array(await file.arrayBuffer()), displayName: file.name, mediaType: file.type || null }
        }))
      )
    }
  },
  singleChatAttachments: {
    async prepare(conversationId, expectedDraftRevision, file) {
      const sourcePath = webUtils.getPathForFile(file)
      if (sourcePath) {
        return ipcRenderer.invoke(
          'loom:single-chat-attachment-prepare-path',
          conversationId,
          expectedDraftRevision,
          sourcePath,
          file.name,
          file.type || null
        )
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      return ipcRenderer.invoke(
        'loom:single-chat-attachment-prepare-bytes',
        conversationId,
        expectedDraftRevision,
        file.name,
        file.type || null,
        bytes
      )
    },
    async preparePending(input, file) {
      const sourcePath = webUtils.getPathForFile(file)
      if (sourcePath) {
        return ipcRenderer.invoke(
          'loom:single-chat-pending-attachment-prepare-path',
          input,
          sourcePath,
          file.name,
          file.type || null
        )
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      return ipcRenderer.invoke(
        'loom:single-chat-pending-attachment-prepare-bytes',
        input,
        file.name,
        file.type || null,
        bytes
      )
    },
    remove(conversationId, expectedDraftRevision, attachmentRefId) {
      return ipcRenderer.invoke(
        'loom:single-chat-attachment-remove',
        conversationId,
        expectedDraftRevision,
        attachmentRefId
      )
    }
  },
  attachments: {
    open(locator) {
      return ipcRenderer.invoke('loom:attachment-open', locator)
    },
    reveal(locator) {
      return ipcRenderer.invoke('loom:attachment-reveal', locator)
    }
  },
  filePreview: {
    updateRetention(state) { return ipcRenderer.invoke('loom:file-preview-retention', state) },
    onResourcesReleased(listener) {
      const handler = (_event: Electron.IpcRendererEvent, value: { handleIds: string[] }): void => listener(value)
      ipcRenderer.on('loom:file-preview-resources-released', handler)
      return () => ipcRenderer.removeListener('loom:file-preview-resources-released', handler)
    },
    bindThread(threadId) {
      return ipcRenderer.invoke('loom:file-preview-bind-camp', threadId)
    },
    open(request) {
      return ipcRenderer.invoke('loom:file-preview-open', request)
    },
    restore(request) {
      return ipcRenderer.invoke('loom:file-preview-restore', request)
    },
    reopen(request) {
      return ipcRenderer.invoke('loom:file-preview-reopen', request)
    },
    readText(request) {
      return ipcRenderer.invoke('loom:file-preview-read-text', request)
    },
    readPage(request) {
      return ipcRenderer.invoke('loom:file-preview-read-page', request)
    },
    resolveLine(request) {
      return ipcRenderer.invoke('loom:file-preview-resolve-line', request)
    },
    readBinary(request) {
      return ipcRenderer.invoke('loom:file-preview-read-binary', request)
    },
    prepareHtmlSite(request) {
      return ipcRenderer.invoke('loom:file-preview-prepare-html-site', request)
    },
    releaseHtmlSite(request) {
      return ipcRenderer.invoke('loom:file-preview-release-html-site', request)
    },
    prepareHtml(request) {
      return ipcRenderer.invoke('loom:file-preview-prepare-html', request)
    },
    reload(request) {
      return ipcRenderer.invoke('loom:file-preview-reload', request)
    },
    release(request) {
      return ipcRenderer.invoke('loom:file-preview-release', request)
    },
    openInSystem(request) {
      return ipcRenderer.invoke('loom:file-preview-open-in-system', request)
    },
    revealInFolder(request) {
      return ipcRenderer.invoke('loom:file-preview-reveal', request)
    },
    copyPath(request) {
      return ipcRenderer.invoke('loom:file-preview-copy-path', request)
    },
    chooseAuthorizedRoot(request) {
      return ipcRenderer.invoke('loom:file-preview-choose-root', request)
    },
    onExternalUpdate(listener) {
      const handler = (
        _event: Electron.IpcRendererEvent,
        value: Parameters<typeof listener>[0]
      ): void => listener(value)
      ipcRenderer.on('loom:file-preview-external-update', handler)
      return () => ipcRenderer.removeListener('loom:file-preview-external-update', handler)
    }
  },
  clipboard: {
    write(input) {
      return ipcRenderer.invoke('loom:clipboard-write', input)
    }
  },
  selectWorkspaceDirectory() {
    return ipcRenderer.invoke('loom:select-workspace-directory')
  },
  selectRuntimeExecutable() {
    return ipcRenderer.invoke('loom:select-runtime-executable')
  },
  selectSkillImportDirectory() {
    return ipcRenderer.invoke('loom:select-skill-import-directory')
  },
  revealProjectDirectory(projectPath) {
    return ipcRenderer.invoke('loom:reveal-project-directory', projectPath)
  },
  revealSkill(skillId: string) {
    return ipcRenderer.invoke('loom:reveal-skill', skillId)
  },
  revealMcpConfig() {
    return ipcRenderer.invoke('loom:reveal-mcp-config')
  },
  exportMemory() {
    return ipcRenderer.invoke('loom:export-memory')
  },
  exportDiagnostics() {
    return ipcRenderer.invoke('loom:export-diagnostics')
  },
  revealDiagnosticsExport(path: string) {
    return ipcRenderer.invoke('loom:reveal-diagnostics-export', path)
  },
  exportMonitoring(filter) {
    return ipcRenderer.invoke('loom:export-monitoring', filter)
  },
  revealMonitoringExport(path: string) {
    return ipcRenderer.invoke('loom:reveal-monitoring-export', path)
  },
  platform: process.platform
}

contextBridge.exposeInMainWorld('loom', api)
