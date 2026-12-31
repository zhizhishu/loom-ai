import './structured-clone'
import '../../desktop/src/renderer/src/loom-native/layers.css'
import '../../desktop/src/renderer/src/runtime-error-log'
import { browserAuthStorage } from './auth-storage'
import { acquireTabRecovery, type TabStatus } from './tab-recovery'
import { timeoutSignal, withAbort } from './abort'
import { StartupFailure, StartupProgress, WebErrorBoundary } from './StartupNotice'
import { takeLoginTicket } from './login-ticket'
import { StrictMode, lazy, Suspense, useEffect, useState, useRef } from 'react'
import { HostWorkspacePicker } from './HostWorkspacePicker'
import { WebLogin } from './WebLogin'
import { EmailRequestPage, takeAuthMailLink, type AuthMailLink } from './EmailRequestPage'
import { ResetPasswordPage } from './ResetPasswordPage'
import type { AuthProviderKind, AuthStatus, InviteRedeemInput, OAuthIntent, PasswordLoginInput } from './WebLogin'
import type { AccountUser, AuthAccountPort } from './AuthAccountSection'
import type { AdminConsolePort } from './AdminConsole'
import type { BusinessEnvironment } from '../../desktop/src/renderer/src/business-environment'
import { WebConnectionRecovery } from './WebConnectionRecovery'
import { browserGeneralPreferences } from './general-preferences'
import { createLoginLanguagePreferences } from './login-language'
import { observeInterfaceLanguage, useUiText } from '../../desktop/src/renderer/src/interface-language'
import { LanguagePreferenceReadNotice } from '../../desktop/src/renderer/src/LanguagePreferenceControl'
import type { InterfaceLanguageApi, WorkspaceSelection } from '@contracts'
import { createRoot } from 'react-dom/client'
import { readSettingsSectionLink, settingsSectionHref, type SettingsSectionId } from '../../desktop/src/renderer/src/loom-native/settings-sections'
import { ThreadClientProvider } from '../../desktop/src/renderer/src/camp-client'
import { CurrentUserProfileProvider } from '../../desktop/src/renderer/src/CurrentUserProfile'
import { ConsoleClient, HttpRequestError, type ConnectionState, type WebOAuthIntent } from './client'
import { registerWorkspaceFileReader, registerWorkspaceTreeLoader, type WorkspaceTreeModel } from '../../desktop/src/renderer/src/WorkspaceProjectTree'
import { UploadStatus } from './UploadStatus'
import { browserPlatform } from './browser-platform'
import './native-entry.css'

const transport = new ConsoleClient(window.location.origin, fetch, sessionStorage, browserAuthStorage(window.location.origin))
registerWorkspaceTreeLoader(async (threadId, relative): Promise<WorkspaceTreeModel | null> => {
  try {
    const page = await transport.workspaceFiles({ threadId, relative, op: 'list' })
    const entries = page.entries ?? []
    return {
      ownerName: page.ownerName ?? '',
      online: page.online !== false,
      lastHeartbeat: page.lastHeartbeat,
      status: entries.length === 0 ? 'empty' : 'ready',
      relative,
      entries,
      truncated: page.truncated,
    }
  } catch (error) {
    if (error instanceof HttpRequestError && error.code === 'workspace_not_found') return null
    if (error instanceof HttpRequestError && error.code === 'node_offline') {
      const detail = error as HttpRequestError & { ownerName?: string }
      return { ownerName: detail.ownerName ?? '', online: false, status: 'offline', relative, entries: [], message: error.message }
    }
    return { ownerName: '', online: false, status: 'error', relative, entries: [], message: '列出文件失败' }
  }
})
registerWorkspaceFileReader(async (threadId, relative) => {
  const page = await transport.workspaceFiles({ threadId, relative, op: 'read' })
  const encoded = page.data ?? ''
  const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0))
  return { path: relative, text: new TextDecoder().decode(bytes), size: page.size ?? bytes.length, truncated: Boolean(page.truncated) }
})
const entryKind = document.querySelector<HTMLMetaElement>('meta[name="loom-host-kind"]')?.content
const hostKind = entryKind === 'desktop' || entryKind === 'server' ? entryKind : null
if (typeof navigator !== 'undefined') document.documentElement.dataset.platform = browserPlatform()
document.documentElement.dataset.loomSurface = 'web'
// Web-only route state: the entry serves the authenticated app at `/` (with `?section=`)
// and the public share page at `/s/<token>` (S1's shares route returns the same bundle).
// The public path mounts SharePage below and never runs login initialization.
const PUBLIC_SHARE_PATH = /^\/s\/([A-Za-z0-9_-]{1,128})\/?$/
const publicShareToken = PUBLIC_SHARE_PATH.exec(window.location.pathname)?.[1] ?? null
function onSettingsEntryPath(): boolean {
  return window.location.pathname === '/'
}
// Read the link when the app mounts, not at module load: a shell remount after the user opened a
// section keeps that section instead of resetting it to whatever the first address said.
function readLinkedSettingsSection(): SettingsSectionId | null {
  return onSettingsEntryPath() ? readSettingsSectionLink(window.location.search) : null
}
function syncSettingsSectionUrl(section: SettingsSectionId | null): void {
  if (!onSettingsEntryPath()) return
  const search = settingsSectionHref(section)
  if (search === window.location.search) return
  // Replace, never push: one history entry, and the fragment stays (`login-ticket.ts` strips its own).
  window.history.replaceState(window.history.state, '', window.location.pathname + search + window.location.hash)
}
const loginTheme = matchMedia('(prefers-color-scheme: dark)')
function applyLoginTheme(): void {
  document.documentElement.dataset.theme = loginTheme.matches ? 'night' : 'day'
  document.documentElement.style.colorScheme = loginTheme.matches ? 'dark' : 'light'
}
applyLoginTheme()

/**
 * 邀请链接：`#invite=` 与 `?invite=` 都接受，读到的同时就从地址里抹掉（与扫码票同一纪律：
 * 一次性材料不进历史记录、不进 state 以外的存储）。其余 hash/query 原样保留，
 * 所以 Host 的 `#login-ticket=` 回跳与本读取互不覆盖。
 */
function takeInviteToken(location: Pick<Location, 'hash' | 'pathname' | 'search'> = window.location,
  history: Pick<History, 'state' | 'replaceState'> = window.history): string | null {
  const fragment = new URLSearchParams(location.hash.slice(1))
  const query = new URLSearchParams(location.search)
  const fromHash = fragment.get('invite')
  const fromQuery = query.get('invite')
  if (fromHash === null && fromQuery === null) return null
  fragment.delete('invite')
  query.delete('invite')
  const search = query.toString()
  const hash = fragment.toString()
  history.replaceState(history.state, '', location.pathname + (search ? `?${search}` : '') + (hash ? `#${hash}` : ''))
  // 只挡空值；格式与有效期由 Host 裁决，本页不提前判死一个邀请。
  return (fromHash ?? fromQuery ?? '').trim() || null
}
// Read and scrub mail/invite tokens exactly once, outside StrictMode and before recovery;
// public share pages (/s/<token>) never consume auth mail or invite fragments.
const startupAuthMail = publicShareToken === null ? takeAuthMailLink(window.location, window.history) : null
const startupInvite = publicShareToken === null ? takeInviteToken() : null
let startupScanning = false
// The lease, like the one-shot ticket, belongs to the document across StrictMode remounts.
let tabStatus: TabStatus = 'checking'
let tabListener: ((status: TabStatus) => void) | undefined
function reportTab(status: TabStatus): void { tabStatus = status; tabListener?.(status) }
let retryStartup: (() => Promise<boolean>) | null = null
// 恢复流程懒启动：公开分享页（/s/<token>）不做任何登录初始化，连 tab 恢复与 ticket
// 扫描都不发起；只有登录入口第一次挂载时才创建这个 Promise（StrictMode 重挂共用同一份）。
let recovery: Promise<boolean> | null = null
function ensureRecovery(): Promise<boolean> {
  if (recovery === null) {
    recovery = (async () => {
      // Synchronous fragment removal happens before the first await. StrictMode
      // remounts subscribe to this one promise, never redeem the ticket twice.
      let ticket: string | null = null
      let ticketError: unknown
      try { ticket = takeLoginTicket(); startupScanning = ticket !== null } catch (error) { ticketError = error }
      const owner = await acquireTabRecovery(sessionStorage, reportTab).catch(error => { reportTab('blocked'); throw error })
      reportTab('owned')
      let restored = false
      try { restored = await transport.restore(owner.fork, owner.assert, ticket === null && !ticketError) }
      catch (error) {
        if (ticket === null && !ticketError) retryStartup = () => transport.restore(owner.fork, owner.assert)
        throw error
      }
      if (ticketError) throw ticketError
      if (ticket !== null) {
        try { await transport.loginTicket(ticket) } finally { ticket = null }
        return true
      }
      return restored
    })()
  }
  return recovery
}

const loginPreferences = createLoginLanguagePreferences(browserGeneralPreferences(null))
const loginLanguageApi = loginPreferences.api

/** 分享端口（线 S）：端口对象即会话身份——每次认证变化都新建实例，
 *  明文链接记忆（shares-client 的 WeakMap）按端口隔离，换登录后旧链接不可达。 */
function createWebSharesPort(transport: ConsoleClient): NonNullable<BusinessEnvironment['shares']> {
  return {
    list: () => transport.listShares(),
    create: (source, expiresInDays) => transport.createShare(source, expiresInDays),
    createCopy: (source, expiresInDays) => transport.createCopyShare(source, expiresInDays),
    revoke: id => transport.revokeShare(id),
  }
}

/**
 * Web 账号区的两个端口：组件是纯受控展示层，Host 调用全部走 ConsoleClient 的认证通道，
 * 本函数只做装配，不读写任何凭据。端口只在 Web 接线里注入（Desktop 环境从不经过这里，
 * `account` / `admin` 在桌面版恒缺省，所以那两块也不出现）。
 */
function attachWebAccount(environment: BusinessEnvironment, transport: ConsoleClient,
  onError: (message: string) => void, identity: AccountUser | null): void {
  const account: AuthAccountPort = {
    load: () => transport.accountSnapshot(),
    // 绑定的整页跳转由接线层发起；失败时只有这里能说清楚。
    beginBind: kind => { void transport.startOAuth(kind, 'bindSelf').catch(error => onError(error instanceof Error ? error.message : '绑定没有开始，请重试。')) },
    unbind: credentialId => transport.unbindCredential(credentialId),
    setPassword: input => transport.setAccountPassword(input),
    revokeDevice: async deviceId => { await transport.revokeDevice(deviceId) },
    prepareMyExport: () => transport.prepareMyExport(),
    resendEmailVerification: () => transport.resendEmailVerification()
  }
  environment.account = account
  // 分享端口（线 S）：登录成员就能用，不要求 Owner。首次登录在这里挂；此后的每次
  // 认证变化（重新登录/换绑/登出）都在下面的认证事件里换新端口或撤销，明文记忆随之隔离。
  environment.shares = createWebSharesPort(transport)
  // 管理台只给 `/auth/me` 明说的 Owner：读不到或角色不符就不挂入口，不拿会话里的角色猜。
  if (identity?.role !== 'owner') return
  environment.admin = {
    viewer: { userId: identity.userId, role: 'owner' },
    settings: () => transport.adminSettings(),
    saveSettings: input => transport.saveAdminSettings(input),
    invites: () => transport.adminInvites(),
    createInvite: input => transport.adminCreateInvite(input),
    revokeInvite: inviteId => transport.adminRevokeInvite(inviteId),
    users: () => transport.adminUsers(),
    setUserStatus: input => transport.adminSetUserStatus(input),
    deleteUser: input => transport.adminDeleteUser(input),
    inspect: userId => transport.adminInspect(userId),
    prepareFile: input => transport.adminPrepareFile(input),
    prepareExport: input => transport.adminPrepareExport(input),
    listAudit: () => transport.adminAudit(),
    resetPassword: input => transport.adminResetPassword({userId: input.userId, identifier: input.identifier, nextPassword: input.password}),
    adminMailConfig: () => transport.adminMailConfig(),
    saveAdminMailConfig: input => transport.saveAdminMailConfig(input),
    testMail: email => transport.testMail(email),
  }
}

type Workspace = ReturnType<typeof import('./camp-adapter').createThreadAdapter> & {
  App: typeof import('../../desktop/src/renderer/src/loom-native/LoomApp').LoomApp
  scope: string
}

function WebEntry() {
  useEffect(() => {
    const root = document.documentElement
    const viewport = window.visualViewport
    const update = (): void => {
      if (viewport && viewport.scale !== 1) return
      root.style.setProperty('--ln-visual-viewport-height', `${viewport?.height ?? window.innerHeight}px`)
    }
    update()
    viewport?.addEventListener('resize', update)
    window.addEventListener('resize', update)
    return () => {
      viewport?.removeEventListener('resize', update)
      window.removeEventListener('resize', update)
      root.style.removeProperty('--ln-visual-viewport-height')
    }
  }, [])

  const t = useUiText()
  const [authMailLink, setAuthMailLink] = useState<AuthMailLink | null>(startupAuthMail)
  const authMailRef = useRef(authMailLink)
  const [mailGeneration, setMailGeneration] = useState(0)
  const navigateAuthMail = (next: AuthMailLink | null): void => {
    if (authMailRef.current && authMailRef.current !== next) authMailRef.current.token = null
    authMailRef.current = next
    setAuthMailLink(next)
    setMailGeneration(value => value + 1)
  }
  useEffect(() => {
    const changed = (): void => navigateAuthMail(takeAuthMailLink(window.location, window.history))
    window.addEventListener('hashchange', changed)
    return () => { window.removeEventListener('hashchange', changed) }
  }, [])
  const [workspaceChoice, setWorkspaceChoice] = useState<{ resolve(value: WorkspaceSelection | null): void } | null>(null)
  const selectWorkspace = async (): Promise<WorkspaceSelection | null> => {
    return new Promise(resolve => setWorkspaceChoice({ resolve }))
  }
  const finishWorkspace = (value: WorkspaceSelection | null): void => { workspaceChoice?.resolve(value); setWorkspaceChoice(null) }
  const [adapter, setAdapter] = useState<Workspace | null>(null)
  const [authenticated, setAuthenticated] = useState(false)
  const [authGeneration, setAuthGeneration] = useState(0)
  const [workspaceFailed, setWorkspaceFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [scanning, setScanning] = useState(startupScanning)
  const [restoring, setRestoring] = useState(true)
  const [ownership, setOwnership] = useState(tabStatus)
  const [restoreTimedOut, setRestoreTimedOut] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorDiagnostic, setErrorDiagnostic] = useState<string | null>(null)
  const [connection, setConnection] = useState<ConnectionState>('connecting')
  // 邀请 token 只在本页状态里活一次：拿到后立刻从地址抹除（`takeInviteToken`），不写存储。
  const [inviteToken, setInviteToken] = useState<string | null>(startupInvite)
  // 三种取值刻意分开：null = 已接线但还没读到；undefined = 读不到（退回旧 Token 入口）；对象 = Host 的答复。
  const [authStatus, setAuthStatus] = useState<AuthStatus | null | undefined>(null)
  const adapterRef = useRef<Workspace | null>(null)
  const authEpoch = useRef(0)
  const preparing = useRef<{ scope: string; epoch: number; promise: Promise<void> } | null>(null)
  const sessionScope = (): string | null => transport.editingScope
    ? `${transport.editingScope}|${transport.cloudUser?.id ?? ''}|${transport.cloudUser?.role ?? ''}`
    : null
  const openWorkspace = (): Promise<void> => {
    const scope = sessionScope()
    if (tabStatus !== 'owned' || !transport.authenticated || !scope || authMailRef.current) return Promise.resolve()
    if (adapterRef.current?.scope === scope) return Promise.resolve()
    const epoch = authEpoch.current
    const inFlight = preparing.current
    if (inFlight?.scope === scope && inFlight.epoch === epoch) return inFlight.promise
    const isCurrent = () => tabStatus === 'owned' && authEpoch.current === epoch && transport.authenticated
      && sessionScope() === scope && !authMailRef.current
    setWorkspaceFailed(false)
    const promise: Promise<void> = (async () => {
      const [{ LoomApp: App }, { createThreadAdapter }] = await withAbort(Promise.all([
        import('../../desktop/src/renderer/src/loom-native/LoomApp'),
        import('./camp-adapter'),
      ]), timeoutSignal(25_000))
      if (!isCurrent()) return
      const next = createThreadAdapter(transport, selectWorkspace)
      // Transfer an explicit login-page choice only to this verified scope.
      try { await loginPreferences.transferTo(next.environment.preferences.generalPreferences) }
      catch { if (isCurrent()) setError('语言偏好未能保存，请重试。') }
      if (!isCurrent()) return
      const identity = await transport.accountSnapshot().then(snapshot => snapshot.user).catch(() => null)
      if (!isCurrent()) return
      attachWebAccount(next.environment, transport, message => setError(message), identity)
      const workspace = { ...next, App, scope }
      adapterRef.current = workspace
      setAdapter(workspace)
    })().catch(cause => {
      if (isCurrent()) { setWorkspaceFailed(true); throw cause }
    }).finally(() => {
      if (preparing.current?.promise === promise) preparing.current = null
    })
    preparing.current = { scope, epoch, promise }
    return promise
  }
  const languageApi = adapter?.environment.preferences.generalPreferences ?? loginLanguageApi
  const [readyLanguageApi, setReadyLanguageApi] = useState<InterfaceLanguageApi | null>(null)
  useEffect(() => observeInterfaceLanguage(languageApi, () => setReadyLanguageApi(languageApi)), [languageApi])
  useEffect(() => {
    // Once mounted, BusinessApp owns the scoped appearance, including re-login.
    if (adapter) return
    loginTheme.addEventListener('change', applyLoginTheme)
    return () => loginTheme.removeEventListener('change', applyLoginTheme)
  }, [adapter])
  useEffect(() => {
    const unsubscribe = transport.onAuthenticationChanged(() => {
      authEpoch.current++
      const mounted = adapterRef.current
      setWorkspaceFailed(false)
      setRestoreTimedOut(false)
      if (mounted) {
        // An expired tab retains hidden drafts for the same scope. Never rebind an
        // old account's live shell, even briefly, to a different authenticated scope.
        if (transport.authenticated && sessionScope() === mounted.scope) {
          mounted.environment.shares = createWebSharesPort(transport)
        } else {
          delete mounted.environment.shares
          if (transport.authenticated) {
            adapterRef.current = null
            setAdapter(null)
          }
        }
      }
      setAuthenticated(transport.authenticated)
      setAuthGeneration(value => value + 1)
    })
    return () => { authEpoch.current++; unsubscribe() }
  }, [])
  useEffect(() => {
    if (!authenticated) return
    return transport.subscribe(change => {
      const current = adapterRef.current
      if (current && sessionScope() === current.scope) current.invalidate(change)
    }, setConnection)
  }, [authenticated, authGeneration])
  useEffect(() => {
    if (authenticated && !authMailLink) return
    let active = true
    // 先画“正在读取登录方式”，读到才换主入口；读不到就退回旧 Token 入口并说明原因。
    setAuthStatus(null)
    void transport.authStatus().then(status => { if (active) setAuthStatus(status) }, error => {
      if (!active) return
      setAuthStatus(undefined)
      setError(error instanceof Error ? error.message : '读取登录方式失败，请重试。')
    })
    return () => { active = false }
  }, [authenticated, authGeneration, authMailLink])
  useEffect(() => {
    let cancelled = false
    tabListener = setOwnership
    setOwnership(tabStatus)
    void ensureRecovery().then(async restored => {
      if (cancelled) return
      if (restored && transport.authenticated) {
        if (!authMailRef.current) await openWorkspace()
        if (!cancelled) setAuthenticated(transport.authenticated)
      }
    }).catch(e => {
      if (cancelled) return
      if (e instanceof DOMException && e.name === 'TimeoutError' && !transport.authenticated) setRestoreTimedOut(true)
      setError(e instanceof TypeError ? '暂时无法连接，网络恢复后会重试。' : e instanceof Error ? e.message : '恢复失败，请重试。')
    }).finally(() => { if (!cancelled) { setRestoring(false); setScanning(false) } })
    return () => { cancelled = true; tabListener = undefined }
  }, [])
  useEffect(() => {
    if (restoring || authenticated) return
    let active = true, pending = false
    const retry = async (): Promise<void> => {
      if (tabStatus !== 'owned' || !retryStartup || pending || document.visibilityState !== 'visible') return
      pending = true
      try {
        const restored = await retryStartup()
        retryStartup = null
        if (active) setRestoreTimedOut(false)
        if (active && restored && transport.authenticated) {
          if (!authMailRef.current) await openWorkspace()
          if (active) { setAuthenticated(transport.authenticated); setError(null) }
        }
      } catch { /* Keep credentials and the visible connection error for retry. */ }
      finally { pending = false }
    }
    const timer = setInterval(() => { void retry() }, 30_000)
    const online = (): void => { void retry() }
    window.addEventListener('online', online)
    return () => { active = false; clearInterval(timer); window.removeEventListener('online', online) }
  }, [restoring, authenticated])
  useEffect(() => transport.onRecovered(() => {
    if (transport.authenticated && adapter && adapterRef.current === adapter && sessionScope() === adapter.scope) adapter.invalidate()
  }), [adapter])
  useEffect(() => {
    if (!authenticated) return
    const renew = (): void => {
      if (document.visibilityState !== 'visible') return
      // iOS suspends SSE with the page; resume from the last event id now
      // instead of waiting out the reconnect backoff.
      transport.wakeLive()
      void transport.renewIfNeeded().catch(() => undefined)
    }
    renew()
    const timer = setInterval(renew, 60_000)
    window.addEventListener('online', renew)
    document.addEventListener('visibilitychange', renew)
    return () => { clearInterval(timer); window.removeEventListener('online', renew); document.removeEventListener('visibilitychange', renew) }
  }, [authenticated])
  useEffect(() => {
    let active = true
    const scanned = (): void => {
      // 邀请片段先抹除并收进状态；它不参与后面的扫码票解析。
      const invite = takeInviteToken()
      if (invite) setInviteToken(invite)
      let ticket: string | null
      try { ticket = takeLoginTicket() } catch (e) { setError(e instanceof Error ? e.message : '扫码登录失败。'); return }
      if (ticket === null) return
      setBusy(true); setScanning(true); setError(null)
      // Same-document scans reuse this tab's verified editor. Copied tabs were
      // already separated by startup recovery before this handler can sign in.
      void ensureRecovery().catch(() => false).then(() => {
        if (tabStatus !== 'owned') throw new Error('无法确认标签页的编辑归属，请重新加载。')
        return transport.loginTicket(ticket!)
      }).then(async () => {
        if (!active) return
        await openWorkspace(); if (active) setAuthenticated(transport.authenticated)
      }).catch(e => { if (active) setError(e instanceof Error ? e.message : '扫码登录失败。') })
        .finally(() => { ticket = null; if (active) { setBusy(false); setScanning(false) } })
    }
    window.addEventListener('hashchange', scanned)
    return () => { active = false; window.removeEventListener('hashchange', scanned) }
  }, [])
  const login = async (token: string): Promise<void> => {
    if (busy || restoring) return
    setBusy(true); setError(null); setErrorDiagnostic(null)
    retryStartup = null
    try {
      await transport.login(token)
      await openWorkspace()
      setAuthenticated(transport.authenticated)
    } catch (e) {
      setError(e instanceof TypeError ? '暂时无法连接，请检查网络后重试。' : e instanceof Error ? e.message : '登录失败，请重试。')
      const record = e && typeof e === 'object' ? e as { code?: unknown; status?: unknown } : null
      const code = typeof record?.code === 'string' && record.code ? record.code : ''
      const statusText = typeof record?.status === 'number' && record.status > 0 ? `HTTP ${record.status}` : ''
      setErrorDiagnostic([code, statusText].filter(Boolean).join(' · ') || null)
    }
    finally { setBusy(false) }
  }
  /** 账号密码登录：失败原样抛回给登录页，由它就地显示 Host 的话。 */
  const passwordLogin = async (input: PasswordLoginInput): Promise<void> => {
    if (busy || restoring) throw new Error('登录正在进行中，请稍候。')
    setBusy(true); setError(null); retryStartup = null
    try {
      await transport.loginWithPassword(input)
      await openWorkspace()
      setAuthenticated(transport.authenticated)
    } finally { setBusy(false) }
  }
  /** 邀请注册：同一张 ticket 通道；成功后邀请链接不再有意义，立刻从状态里消掉。 */
  const redeemInvite = async (input: InviteRedeemInput): Promise<void> => {
    if (busy || restoring) throw new Error('登录正在进行中，请稍候。')
    setBusy(true); setError(null); retryStartup = null
    try {
      await transport.redeemInvite(input)
      setInviteToken(null)
      await openWorkspace()
      setAuthenticated(transport.authenticated)
    } finally { setBusy(false) }
  }
  /** 第三方登录是整页跳转：成功时浏览器已经离开本页，这里只负责报告没开始的原因。
   *  带着邀请 token 点登录 = 用这个账号接受邀请（Q6：`login` 映成 `redeemInvite`）。 */
  const oauthLogin = (provider: AuthProviderKind, intent: OAuthIntent, bootstrapCode?: string): void => {
    if (busy || restoring) return
    const wire: WebOAuthIntent = intent === 'claim-owner' ? 'claimOwner' : inviteToken ? 'redeemInvite' : 'login'
    setError(null)
    void transport.startOAuth(provider, wire, { ...(inviteToken ? { inviteToken } : {}), ...(bootstrapCode ? { bootstrapCode } : {}) })
      .catch(error => setError(error instanceof Error ? error.message : '第三方登录没有开始，请重试。'))
  }
  useEffect(() => {
    if (ownership === 'owned' && authenticated && !authMailLink && (!adapter || adapter.scope !== sessionScope())) {
      void openWorkspace().catch(() => setError('工作区加载失败，请重试。'))
    }
  }, [authenticated, authGeneration, authMailLink, adapter, ownership])
  const leaveMail = (): void => {
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
    navigateAuthMail(null)
  }
  const requestMail = (): void => {
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search + '#forgot-password')
    navigateAuthMail({ kind: 'forgot', token: null })
  }
  const current = !authenticated || adapter?.scope === sessionScope() ? adapter : null
  const App = current?.App
  if (readyLanguageApi !== languageApi) return <StartupProgress message={t('正在加载…')} />
  // Mail links remain reachable in logged-in tabs and do not wait for workspace restoration.
  if (authMailLink) return <><LanguagePreferenceReadNotice />{authMailLink.kind === 'reset'
    ? <ResetPasswordPage key={mailGeneration} link={authMailLink} onLogin={leaveMail} onRequest={requestMail}
        reset={async (token, password) => {
          await ensureRecovery().catch(() => false)
          await transport.resetPassword(token, password)
          retryStartup = null; setError(null)
        }} />
    : <EmailRequestPage key={mailGeneration} link={authMailLink} mailEnabled={authStatus?.mailEnabled ?? (authStatus === null ? null : false)}
        request={email => transport.requestPasswordReset(email)} verify={token => transport.verifyEmail(token)} onLogin={leaveMail} />}</>
  const leaseNotice = ownership === 'blocked' ? <StartupFailure message="无法确认标签页的编辑归属。请重新加载后再编辑。" />
    : ownership === 'checking' ? <StartupProgress message={t('正在恢复登录…')} /> : null
  if (!current && leaseNotice) return leaseNotice
  if (restoring && !current) return <StartupProgress message={t(scanning ? '正在扫码登录…' : '正在恢复登录…')} />
  if (!current && restoreTimedOut && !authenticated) return <StartupFailure message="恢复登录超时，请重新加载。" />
  const hideWorkspace = !authenticated || ownership !== 'owned'
  return <>
    {leaseNotice}
    <LanguagePreferenceReadNotice />
    <WebConnectionRecovery transport={transport} enabled={authenticated} onNotice={setError}>
      {current && App && <div key={current.scope} className="web-authenticated-shell" hidden={hideWorkspace} inert={hideWorkspace}><ThreadClientProvider client={current.environment.client}>
        <CurrentUserProfileProvider api={current.profile}>
          <App environment={current.environment} initialSettingsSection={readLinkedSettingsSection()} onSettingsSectionChange={syncSettingsSectionUrl} onLogout={() => { setError(null); void transport.logout().then(() => { if (!transport.authenticated && adapterRef.current === current) { adapterRef.current = null; setAdapter(null) } }, e => setError(e instanceof Error ? e.message : '退出未完成，请重试。')) }} />
        </CurrentUserProfileProvider>
      </ThreadClientProvider></div>}
      {authenticated && !current && (workspaceFailed
        ? <StartupFailure message={t('工作区加载失败，请重试。')} />
        : <StartupProgress message={t('正在加载…')} />)}
      {authenticated && connection === 'reconnecting' && <div className="web-live-status" role="status">{t('实时更新重连中…')}</div>}
      {authenticated && <UploadStatus transport={transport} />}
      {authenticated && error && <div className="web-recovery-error" role="alert">{t(error)}<button type="button" className="quiet-button compact" onClick={() => setError(null)}>{t('关闭')}</button></div>}
      {workspaceChoice && <HostWorkspacePicker transport={transport} onSelect={finishWorkspace} />}
    </WebConnectionRecovery>
    {!authenticated && ownership === 'owned' && <WebLogin languageApi={languageApi} hostKind={hostKind}
      status={scanning ? 'scanning' : restoring ? 'restoring' : busy ? 'submitting' : null}
      error={error} errorDiagnostic={errorDiagnostic} onLogin={token => { void login(token) }}
      authStatus={authStatus} inviteToken={inviteToken}
      onPasswordLogin={passwordLogin} onOAuthLogin={oauthLogin} onRedeemInvite={redeemInvite} onForgotPassword={requestMail} />}
  </>
}

const root = createRoot(document.getElementById('root')!)
function renderShare(token: string): void {
  function RetryShare() {
    const t = useUiText()
    return <main role="alert">{t('加载失败')} <button type="button" onClick={() => window.location.reload()}>{t('重试')}</button></main>
  }
  const SharePage = lazy<typeof import('./SharePage').default>(() => withAbort(import('./SharePage'), timeoutSignal(25_000)).catch(() => ({ default: RetryShare })))
  root.render(<StrictMode><WebErrorBoundary><Suspense fallback={<StartupProgress message="正在加载…" />}>
    <SharePage token={token} />
  </Suspense></WebErrorBoundary></StrictMode>)
}
if (publicShareToken !== null) {
  renderShare(publicShareToken)
} else {
  root.render(<StrictMode><WebErrorBoundary><WebEntry /></WebErrorBoundary></StrictMode>)
}
