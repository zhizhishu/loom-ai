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

/** Owner 新建账号的回复：口令只在这一个响应里出现，调用方只显示一次，不保存、不重放。 */
export interface CloudUserCreation {
  user: CloudUser
  token: string
}

/** Host-owned cloud people access. Only the Web adapter supplies it; Desktop stays single-user. */
export interface CloudPeopleApi {
  /** The signed-in cloud identity; null on single-user Hosts. */
  readonly current: CloudUser | null
  users(): Promise<CloudUser[]>
  /** Owner 新建账号；Host 只返回这一次的口令，调用方负责只显示一次且不落盘。 */
  createUser(input: { userId: string; displayName: string }): Promise<CloudUserCreation>
  /** Owner 移除账号；成功后它不再出现在名册里，也不再能登录这台 Host。 */
  removeUser(userId: string): Promise<void>
  campMembers(campId: string): Promise<string[]>
  addCampMember(campId: string, userId: string): Promise<string[]>
  /** Owner 把某个云用户移出这个群聊；返回 Host 裁决后的成员列表。 */
  removeCampMember(campId: string, userId: string): Promise<string[]>
}

/** Only dependencies the production business shell uses; never a replacement window.loom. */
export interface BusinessEnvironment {
  /** Authenticated optional Host providers; never simulated when absent. */
  workbench?: import('./loom-native/host-services').HostWorkbench
  /** Web boundary simulated tenancy; the Host stays the sole authority. */
  cloudPeople?: CloudPeopleApi
  /** 「我的账号」端口（`/api/v1/auth/*`）。只有 Web 接线会注入；Desktop 恒为 undefined，
   *  所以桌面版不出现这一块。类型直接用 Web 侧组件里的那一份，避免再抄一套形状。 */
  account?: import('../../../../web/src/AuthAccountSection').AuthAccountPort
  /** 实例管理台端口（`/api/v1/admin/*`）。只有 Web 接线的真实 Owner 才注入；Desktop 恒为 undefined。 */
  admin?: import('../../../../web/src/AdminConsole').AdminConsolePort
  /** 分享端口（`/api/v1/shares/*`，线 S）。只有 Web 接线注入；Desktop 恒为 undefined，
   *  桌面版不出现分享入口（公开链接由云端 Host 提供）。形状在 web 侧 `shares-client.ts`。 */
  shares?: import('../../../../web/src/shares-client').SharesApi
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
  desktop?: Pick<LoomApi, 'desktopSession' | 'onboarding' | 'appLifecycle' | 'userAutomation' | 'appUpdates' | 'exportDiagnostics' | 'windowControls' | 'windowClose' | 'hostWeb' | 'remoteHost'> & {
    quickAskShortcut?: import('../../main/quick-ask-shortcut').QuickAskShortcutBridge
    /** Desktop-only floating entry; absent on Web. */
    quickAskFloat?: import('../../preload/global').QuickAskFloatBridge
  }
}
