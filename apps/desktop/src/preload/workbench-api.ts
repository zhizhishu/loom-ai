import type { LoomApi } from '@contracts'
import type {
  ComputerAgentApproval, ComputerAgentGrant, ComputerAgentGrants, ComputerAgentMode, ComputerAgentPort, ComputerControl, ComputerEvent,
  ComputerFrame, ComputerLeaseIdentity, ComputerShareCreation, ComputerStatus, ComputerView, HostWorkbench
} from '../renderer/src/loom-native/host-services'

/** Cloneable frame payload. Blob and AbortSignal stay on the renderer side. */
export type DesktopComputerFrame = Omit<ComputerFrame, 'blob'> & { bytes: Uint8Array }

/** Fixed methods only: callers cannot supply a URL, HTTP method or route. `nodeId`
 *  selects the node-scoped family (`…/nodes/{id}/agents/*`); without it the call stays on
 *  the Owner-only `computer/agents/*` family, exactly as the Web adapter splits them. */
export interface DesktopComputerAgentBridge {
  list(nodeId?: string): Promise<ComputerAgentGrants>
  grant(input: Parameters<ComputerAgentPort['grant']>[0] & { nodeId?: string }): Promise<ComputerAgentGrant>
  revoke(grantId: string, nodeId?: string): Promise<{ revoked: boolean; grantId: string }>
  modeStatus(assistantId: string, nodeId?: string): Promise<{ assistantId: string; mode: ComputerAgentMode }>
  setMode(assistantId: string, mode: ComputerAgentMode, nodeId?: string): Promise<{ assistantId: string; mode: ComputerAgentMode }>
  approvalsList(assistantId?: string): Promise<{ items: ComputerAgentApproval[] }>
  decideApproval(approvalId: string, decision: 'approve' | 'deny', scope?: 'once' | 'run', digest?: string): Promise<{ approvalId: string; status: 'approved' | 'denied' }>
}

export interface DesktopComputerBridge {
  agents: DesktopComputerAgentBridge
  status(nodeId?: string): Promise<ComputerStatus>
  startView(deviceId: string, nodeId?: string): Promise<ComputerView>
  frame(viewId: string, nodeId?: string): Promise<DesktopComputerFrame>
  acquire(viewId: string, deviceId: string, nodeId?: string): Promise<ComputerControl>
  heartbeat(identity: ComputerLeaseIdentity, nodeId?: string): Promise<ComputerControl>
  release(identity: ComputerLeaseIdentity, nodeId?: string): Promise<unknown>
  stop(viewId: string, nodeId?: string): Promise<unknown>
  input(identity: ComputerLeaseIdentity, seq: number, event: ComputerEvent, nodeId?: string): Promise<{ applied: boolean; seq: number; generation: number }>
}

/** Tenant device sharing over the fixed Main operations: four methods, no URL, no HTTP
 *  verb, no credential and no extra scope the caller could smuggle in. Main passes the
 *  Host's JSON through unchanged, so every answer is `unknown` here and the renderer's own
 *  readers turn it into rows — no shape is promised across IPC that was never checked. */
export interface DesktopComputerSharingBridge {
  sharedNodes(): Promise<unknown>
  list(nodeId: string): Promise<unknown>
  create(nodeId: string, input: ComputerShareCreation): Promise<unknown>
  revoke(nodeId: string, grantId: string): Promise<unknown>
}

export type DesktopWorkbenchBridge = Pick<HostWorkbench, 'catalog' | 'preview' | 'importMcp'> & {
  computer: DesktopComputerBridge
  computerNodes: NonNullable<HostWorkbench['computerNodes']>
  sharing: DesktopComputerSharingBridge
}

/** T7: one fixed read-only workspace listing. Main owns the Host origin, the session and
 *  the route (`POST /api/v1/nodes/workspaces/files`, op=list); the renderer only names the
 *  thread and the workspace-relative directory, exactly like the other fixed bridges. */
export type DesktopWorkspaceFilesPage = {
  ownerName?: string
  lastHeartbeat?: string | null
  online?: boolean
  entries?: { name: string; kind: 'file' | 'dir' }[]
  truncated?: boolean
}

export type DesktopWorkspaceFilesResult =
  | { ok: true; value: DesktopWorkspaceFilesPage | null }
  | { ok: false; code: string }

export type DesktopLoomApi = LoomApi & {
  workbench: DesktopWorkbenchBridge
  workspaceFiles(input: { threadId: string; relative?: string }): Promise<DesktopWorkspaceFilesResult>
}
