import type { LoomApi } from '@contracts'
import type {
  ComputerAgentPort, ComputerControl, ComputerEvent, ComputerFrame,
  ComputerLeaseIdentity, ComputerStatus, ComputerView, HostWorkbench
} from '../renderer/src/loom-native/host-services'

/** Cloneable frame payload. Blob and AbortSignal stay on the renderer side. */
export type DesktopComputerFrame = Omit<ComputerFrame, 'blob'> & { bytes: Uint8Array }

/** Fixed methods only: callers cannot supply a URL, HTTP method or route. */
export interface DesktopComputerBridge {
  agents: Required<ComputerAgentPort>
  status(nodeId?: string): Promise<ComputerStatus>
  startView(deviceId: string, nodeId?: string): Promise<ComputerView>
  frame(viewId: string, nodeId?: string): Promise<DesktopComputerFrame>
  acquire(viewId: string, deviceId: string, nodeId?: string): Promise<ComputerControl>
  heartbeat(identity: ComputerLeaseIdentity, nodeId?: string): Promise<ComputerControl>
  release(identity: ComputerLeaseIdentity, nodeId?: string): Promise<unknown>
  stop(viewId: string, nodeId?: string): Promise<unknown>
  input(identity: ComputerLeaseIdentity, seq: number, event: ComputerEvent, nodeId?: string): Promise<{ applied: boolean; seq: number; generation: number }>
}

export type DesktopWorkbenchBridge = Pick<HostWorkbench, 'catalog' | 'preview' | 'importMcp'> & {
  computer: DesktopComputerBridge
  computerNodes: NonNullable<HostWorkbench['computerNodes']>
}

export type DesktopLoomApi = LoomApi & { workbench: DesktopWorkbenchBridge }
