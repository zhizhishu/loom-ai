import type { ThreadClient } from './camp-client'

/** Lazy Desktop-only compatibility adapter; importing it never accesses Electron. */
export const desktopThreadClient: ThreadClient = {
  reeditScope: 'desktop:local_user', // Electron userData already isolates the local profile/Core.
  exportMonitoring: async filter => { const path = await window.loom.exportMonitoring(filter); return { exported: Boolean(path), ...(path ? { path } : {}) } },
  revealMonitoringExport: path => window.loom.revealMonitoringExport(path),
  exportDiagnostics: async () => { const path = await window.loom.exportDiagnostics(); return { exported: Boolean(path), ...(path ? { path } : {}) } },
  revealDiagnosticsExport: path => window.loom.revealDiagnosticsExport(path),
  get memberAvatars() { return window.loom.memberAvatars },
  selectSkillImportDirectory: () => window.loom.selectSkillImportDirectory(),
  selectRuntimeExecutable: () => window.loom.selectRuntimeExecutable(),
  revealMcpConfig: () => window.loom.revealMcpConfig(),
  channels: {
    get: () => window.loom.channels.get(), onChanged: listener => window.loom.channels.onChanged(listener),
    publishMemberBot: (agentId, kind) => window.loom.channels.publishMemberBot(agentId, kind),
    retryMemberBot: (agentId, kind) => window.loom.channels.retryMemberBot(agentId, kind),
    selectPublicationApprover: (agentId, userId, kind) => window.loom.channels.selectPublicationApprover(agentId, userId, kind),
    native: {
      connect: kind => window.loom.channels.connect(kind), disconnect: kind => window.loom.channels.disconnect(kind),
      cancelQrAttempt: id => window.loom.channels.cancelQrAttempt(id), refreshLoginQr: id => window.loom.channels.refreshLoginQr(id)
    }
  },
  request: (method, params) => window.loom.request(method, params),
  onEvent: (listener) => window.loom.onEvent(listener),
  onClosePreviewRequested: listener => window.loom.windowControls.onCloseTabRequested(listener),
  get singleChatAttachments() { return window.loom.singleChatAttachments },
  get missionAttachments() { return window.loom.missionAttachments },
  get composerAttachments() { return window.loom.composerAttachments },
  attachmentLocation: async locator => {
    if (locator.owner === 'composer') {
      const path = await window.loom.composerAttachments.location?.(locator)
      return path ? { path, location: 'local' } : null
    }
    const path = await window.loom.request<string | null>('thread.attachments.location', locator)
    return path ? { path, location: 'local' } : null
  },
  attachments: { kind: 'native',
    open: locator => window.loom.attachments.open(locator),
    reveal: locator => window.loom.attachments.reveal(locator)
  },
  get platform() { return window.loom.platform }
}
