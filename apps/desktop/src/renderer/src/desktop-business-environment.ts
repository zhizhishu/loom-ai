import type { BusinessEnvironment } from './business-environment'
import { desktopThreadClient } from './desktop-camp-client'
import { desktopFilePreviewApi } from './desktop-file-preview-api'
import { nodeApiFromChannel } from './nodes-api'
import type { ComputerPort } from './loom-native/host-services'
import type { DesktopComputerFrame } from '../../preload/workbench-api'

const unavailable = { ok: false as const, code: 'nodes_unavailable' }
const desktopNodeChannel = () => typeof window === 'undefined' ? undefined : window.loom?.nodes

/** The request in Main is deadline-bounded; renderer cancellation discards its frame. */
async function desktopFrame(viewId: string, nodeId?: string, signal?: AbortSignal) {
  const abortError = () => new DOMException('Frame cancelled', 'AbortError')
  if (signal?.aborted) throw abortError()
  let onAbort: (() => void) | undefined
  try {
    const frame = await new Promise<DesktopComputerFrame>((resolve, reject) => {
      onAbort = () => reject(abortError())
      signal?.addEventListener('abort', onAbort, { once: true })
      window.loom.workbench.computer.frame(viewId, nodeId).then(resolve, reject)
    })
    if (signal?.aborted) throw abortError()
    const { bytes, ...metadata } = frame
    return { ...metadata, blob: new Blob([new Uint8Array(bytes)], { type: 'image/png' }) }
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

function desktopComputer(nodeId?: string): ComputerPort {
  const channel = () => window.loom.workbench.computer
  return {
    agents: {
      list: () => channel().agents.list(),
      grant: input => channel().agents.grant(nodeId ? { ...input, nodeId } : input),
      revoke: grantId => channel().agents.revoke(grantId),
      modeStatus: assistantId => channel().agents.modeStatus(assistantId),
      setMode: (assistantId, mode) => channel().agents.setMode(assistantId, mode),
      approvalsList: assistantId => channel().agents.approvalsList(assistantId),
      decideApproval: (approvalId, decision, scope, digest) => channel().agents.decideApproval(approvalId, decision, scope, digest)
    },
    status: () => channel().status(nodeId),
    startView: deviceId => channel().startView(deviceId, nodeId),
    frame: (viewId, signal) => desktopFrame(viewId, nodeId, signal),
    acquire: (viewId, deviceId) => channel().acquire(viewId, deviceId, nodeId),
    heartbeat: identity => channel().heartbeat(identity, nodeId),
    release: identity => channel().release(identity, nodeId),
    stop: viewId => channel().stop(viewId, nodeId),
    input: (identity, seq, event) => channel().input(identity, seq, event, nodeId)
  }
}

export const desktopBusinessEnvironment: BusinessEnvironment = {
  workbench: {
    catalog: threadId => window.loom.workbench.catalog(threadId),
    preview: (sourceId, expectedDigest, threadId) => window.loom.workbench.preview(sourceId, expectedDigest, threadId),
    importMcp: (sourceId, expectedDigest, expectedConfigDigest, threadId) => window.loom.workbench.importMcp(sourceId, expectedDigest, expectedConfigDigest, threadId),
    computerNodes: () => window.loom.workbench.computerNodes(),
    computer: desktopComputer(),
    remoteComputer: nodeId => {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(nodeId)) throw new Error('执行节点身份无效。')
      return desktopComputer(nodeId)
    }
  },
  client: desktopThreadClient,
  files: desktopFilePreviewApi,
  nodes: nodeApiFromChannel({
    list: () => desktopNodeChannel()?.list() ?? Promise.resolve(unavailable),
    pair: () => desktopNodeChannel()?.pair() ?? Promise.resolve(unavailable),
    revoke: nodeId => desktopNodeChannel()?.revoke(nodeId) ?? Promise.resolve(unavailable),
    output: (runId, from) => desktopNodeChannel()?.output(runId, from) ?? Promise.resolve(unavailable)
  }),
  get preferences() { return window.loom },
  get desktop() { return window.loom },
  selectWorkspaceDirectory: () => window.loom.selectWorkspaceDirectory(),
  revealProjectDirectory: path => window.loom.revealProjectDirectory(path)
}
