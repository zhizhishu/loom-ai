import type { LoomApi } from '@contracts'
import type { ThreadClient } from './camp-client'
import type { FilePreviewApi } from '@contracts'
import type { NodeApi } from './nodes-api'

/** Cloud person declared by the Host's web boundary (simulated tenancy). */
export interface CloudUser {
  id: string
  displayName: string
  role: string
}

/** Host-owned cloud people access. Only the Web adapter supplies it; Desktop stays single-user. */
export interface CloudPeopleApi {
  /** The signed-in cloud identity; null on single-user Hosts. */
  readonly current: CloudUser | null
  users(): Promise<CloudUser[]>
  campMembers(campId: string): Promise<string[]>
  addCampMember(campId: string, userId: string): Promise<string[]>
}

/** Only dependencies the production business shell uses; never a replacement window.rovai. */
export interface BusinessEnvironment {
  /** Authenticated optional Host providers; never simulated when absent. */
  workbench?: import('./loom-native/host-services').HostWorkbench
  /** Web boundary simulated tenancy; the Host stays the sole authority. */
  cloudPeople?: CloudPeopleApi
  /** Host-registered login devices; only the authenticated Web client supplies it.
   * `currentDeviceId` is the device id the Host returned for this login (null when
   * signed out); without it no row can claim to be 本机. */
  devices?: { list(): Promise<unknown>; revoke(deviceId: string): Promise<unknown>; currentDeviceId?: () => string | null }
  navigationHistory?: import('./desktop-navigation').NavigationHistory
  client: ThreadClient
  files: FilePreviewApi
  preferences: Pick<LoomApi, 'appearance' | 'generalPreferences' | 'navigationPreferences'>
  selectWorkspaceDirectory: LoomApi['selectWorkspaceDirectory']
  nodes: NodeApi
  revealProjectDirectory?: LoomApi['revealProjectDirectory']
  serverUpdates?: LoomApi['appUpdates']
  /** Native startup, updates, lifecycle and notification integration are absent on Web. */
  desktop?: Pick<LoomApi, 'desktopSession' | 'onboarding' | 'appLifecycle' | 'userAutomation' | 'appUpdates' | 'exportDiagnostics' | 'windowControls' | 'windowClose' | 'hostWeb' | 'remoteHost'>
}
