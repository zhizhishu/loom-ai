// LOOM 设置工作台的组装层，属 LOOM 自有实现。
// 浮层与分区交互参考 rokbot packages/web-ui/src/components/settings/SettingsModal.tsx:319-445
// Copyright (c) 2026 rokbot contributors · MIT；沿用 LOOM 的 ConfirmDialog 和离开确认。
// 职责边界：本文件只负责四件事——持有当前分区与手机分区面板的开合、把「未保存改动」
// （连接、个人资料、发信设置）的离开 guard 借给宿主（轨道/会话等离开路径都要先问过）、为每个分区画全页唯一的 h1 并套上
// 只重载本区的错误边界、把「运行端」里点开的引擎带进「连接」分区。分区内容一律由
// SettingsPersonal / SettingsMachine 及其引用的业务模块提供，本页不自己读写 Host。
// 「账户」仅在 Web 接线注入 `account` 端口时分栏；
// 「用户与权限」整区只在注入 `admin` 端口（Web 的所有者）时进导航，桌面端与成员看不到，
// 拿着 `?section=users` 深链接进来也会落回偏好设置。旧的云账号区（发成员 Token）已退役、不再挂载。
import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { WorkspaceSelection } from '@contracts'
import type { BusinessEnvironment, CloudPeopleApi, CloudUser, CloudUserCreation } from '../business-environment'
import { uiAttribute, useUiText } from '../interface-language'
import type { AgentProfile } from './types'
import { ConfirmDialog, FormMessage, SurfaceDialog } from './Controls'
import { Avatar } from './Avatar'
import { Icon } from './icons'
import { writeClipboardText } from '../clipboard'
import { SettingsSidebar, usePhoneSettingsNav } from './SettingsSidebar'
import { preferenceAnchor } from './settings-sidebar-search'
import { availableSettingsSection, DEFAULT_SETTINGS_SECTION, settingsSectionDef, settingsStorage, visibleSettingsSections, writeStoredSettingsSection, type SettingsSectionId } from './settings-sections'
import {
  AboutSection, AccountSection, AccountTabs, DiagnosticsSection, MemorySection, PreferencesSection,
  type AccountDraftState, type SettingsPersonalProps
} from './SettingsPersonal'
import { ConnectionsSection, DeviceSection, RuntimeSection, WorkspaceDirectorySection, type SettingsMachineProps } from './SettingsMachine'
import { AdminConsole } from '../../../../../web/src/AdminConsole'
import type { ProductRuntimeKind } from './runtime-setup-service'
import { ownerAdminPort, settingsPortKey, type SettingsLeaveGuard } from './settings-navigation'
export type { SettingsLeaveGuard } from './settings-navigation'
import './settings-page.css'

export type SettingsPageProps = {
  /** 当前显示的分区。由调用方持有，保证轨道入口和本页看到的是同一个分区。 */
  section: SettingsSectionId
  onSection(section: SettingsSectionId): void
  environment: BusinessEnvironment
  agents: AgentProfile[]
  modelAgent?: SettingsMachineProps['modelAgent']
  onRuntimeSaved?: SettingsMachineProps['onRuntimeSaved']
  theme: 'day' | 'night'
  onTheme(theme: 'day' | 'night'): void
  threadId?: string
  onLogout?(): void
  onRefreshWorkspace?(): void
  onManageAssistants(): void
  /** 工作目录 › 新建工作：离开设置页并让工作面板以这个根打开。 */
  onStartWorkspace(value: WorkspaceSelection): void
  /** Host 侧读取发生变化：重新读能力并刷新会话。 */
  onChanged(): void
  /** 接收本页的未保存 guard；宿主离开设置页的每条路径都先交给它问一遍。 */
  onLeaveGuard?(guard: SettingsLeaveGuard | null): void
}

/** 「先问再走」的回调形状：真要离开时才调用 `leave`。 */
type PendingLeave = { leave(): void; keep?(): void }

/** 干净就直接走；有未保存改动就把离开动作交给 `ask`，由对话框决定放不放行。 */
export function guardSettingsLeave(dirty: boolean, leave: () => void, ask: (leave: () => void) => void) {
  if (dirty) ask(leave)
  else leave()
}

/**
 * 选中一个分区时的完整动作，收起与切换永远发生在同一步里：
 *
 * - 又点了当前分区：只是收起手机面板。没有导航发生，收起不会丢任何东西，所以不问。
 * - 换分区且干净：收起 + 切换一次完成，不出现「面板先收了、又被 guard 拦住」的中间态。
 * - 换分区且有未保存改动：只发起询问；用户确认放弃时才执行 `leave`，那一刻才收起 + 切换；
 *   取消则面板保持展开、分区不变，草稿原样留着。
 */
export function chooseSettingsSection({ dirty, current, next, close, switchTo, ask }: {
  dirty: boolean
  current: SettingsSectionId
  next: SettingsSectionId
  /** 收起手机分区面板。 */
  close(): void
  /** 真正切换分区（本页自己的 `onSection`）。 */
  switchTo(): void
  /** 有未保存改动时先问；`leave` 被执行才算真的离开。 */
  ask(leave: () => void): void
}): void {
  if (next === current) { close(); return }
  guardSettingsLeave(dirty, () => { close(); switchTo() }, ask)
}

/** 一份分区内容：桌面设置浮层和手机全屏面板共用同一条离开路径。
 * 导航随部署显示，手机分区选择器只在切换成功后收起。
 *
 * 导航里画哪些分区由部署决定：桌面端 9 个，注入了管理端口的 Web 所有者 10 个（多一个「用户与权限」）。
 */
export function SettingsPage({
  section, onSection, environment, agents, modelAgent, onRuntimeSaved, theme, onTheme, threadId,
  onLogout, onRefreshWorkspace, onManageAssistants, onStartWorkspace, onChanged, onLeaveGuard
}: SettingsPageProps) {
  const t = useUiText()
  const [query, setQuery] = useState('')
  // 手机分区面板默认收起；桌面档的 CSS 不看这个值。
  const [navOpen, setNavOpen] = useState(false)
  const phone = usePhoneSettingsNav()
  const [jump, setJump] = useState<{ selector: string } | null>(null)
  const pane = useRef<HTMLElement>(null)
  // 个人资料和发信设置分属互斥的分区。当前编辑器只上报离开所需的两个标记，不上交草稿。
  const [dirty, setDirty] = useState(false)
  const [editorDraft, setEditorDraft] = useState<AccountDraftState>({ dirty: false, busy: false })
  const [pendingLeave, setPendingLeave] = useState<PendingLeave | null>(null)
  const pendingLeaveRef = useRef<PendingLeave | null>(null)
  // 错误边界「重试」用的代次：只重挂当前分区，不动侧栏。
  const [retryEpoch, setRetryEpoch] = useState(0)
  // 「运行端 › 查看能力」点开的引擎，带进「连接」分区当初始筛选。
  const [connectionRuntime, setConnectionRuntime] = useState<ProductRuntimeKind | null>(null)
  // 只有 Web 端口明确标识当前所有者时，才显示管理分区。
  const adminPort = ownerAdminPort(environment.admin)
  const sections = useMemo(() => visibleSettingsSections({ admin: adminPort !== undefined }), [adminPort])
  // 桌面端或成员拿着 `?section=users` 深链接进来：正文与导航都落回默认分区。
  const active = availableSettingsSection(section, { admin: adminPort !== undefined })
  // 端口重建或同一端口更换登录者，都要销毁旧管理台、回执和待确认的离开动作。
  const adminKey = active === 'users' && adminPort ? `${settingsPortKey(adminPort)}:${adminPort.viewer.userId}` : null
  const droppedSection = active !== section
  const definition = settingsSectionDef(active)

  const resetLeaveState = useCallback(() => {
    setDirty(false)
    setEditorDraft(current => current.dirty || current.busy ? { dirty: false, busy: false } : current)
  }, [])
  const reportDraft = useCallback((next: AccountDraftState) => {
    setEditorDraft(current => current.dirty === next.dirty && current.busy === next.busy ? current : next)
  }, [])
  const unsaved = dirty || editorDraft.dirty || editorDraft.busy
  // 请求可能在确认框打开时完成。不能把离开说成撤销请求，也不提示放弃已保存的草稿。
  const mail = active === 'users'
  const mailRequest = mail && pendingLeave !== null && (editorDraft.busy || !editorDraft.dirty)
  const leaveTitle = mail
    ? mailRequest ? t('离开发信设置？') : t('放弃未保存的发信设置？')
    : editorDraft.dirty ? t('放弃未保存的个人资料修改？')
      : editorDraft.busy ? t('个人资料还有操作在进行中，仍要离开吗？') : t('放弃未保存的连接修改？')
  const busyOnly = editorDraft.busy && !editorDraft.dirty && !dirty
  const confirmLeave = () => {
    const pending = pendingLeaveRef.current
    pendingLeaveRef.current = null
    setPendingLeave(null)
    // 宿主动作未必真的卸载表单（例如退出失败）；发信草稿由表单在卸载时归还。
    if (!mail) resetLeaveState()
    pending?.leave()
  }
  const keepEditing = useCallback(() => {
    const pending = pendingLeaveRef.current
    pendingLeaveRef.current = null
    setPendingLeave(null)
    pending?.keep?.()
  }, [])
  useEffect(() => () => { pendingLeaveRef.current?.keep?.() }, [])

  useRememberedSection(active)
  // 落回默认分区只报告一次，地址栏与宿主看到的就是真正打开的那一页；离开后重新计数。
  const reportedFallback = useRef(false)
  useEffect(() => {
    if (!droppedSection) { reportedFallback.current = false; return }
    if (reportedFallback.current) return
    reportedFallback.current = true
    onSection(DEFAULT_SETTINGS_SECTION)
  }, [droppedSection, onSection])
  useLayoutEffect(() => {
    if (pendingLeaveRef.current) keepEditing()
    resetLeaveState()
    if (active !== 'connections') setConnectionRuntime(null)
    if (active !== 'preferences') setJump(null)
  }, [active, adminKey, keepEditing, resetLeaveState])

  const askLeave = useCallback((leave: () => void, keep?: () => void) => {
    pendingLeaveRef.current?.keep?.()
    const pending = { leave, keep }
    pendingLeaveRef.current = pending
    setPendingLeave(pending)
  }, [])
  useLeaveGuard(unsaved, onLeaveGuard, askLeave)

  const requestLeave = (leave: () => void) => guardSettingsLeave(unsaved, leave, askLeave)
  const personal: SettingsPersonalProps = {
    environment, agents, theme, onTheme, onRefreshWorkspace,
    onLogout: onLogout && (() => requestLeave(onLogout)),
    onConnections: () => go('connections'), onRuntime: () => go('runtime'),
    onAccountDraftChange: reportDraft
  }
  const machine: SettingsMachineProps = { environment, theme, threadId, onChanged, modelAgent, onRuntimeSaved }
  // 分区正文的唯一出口：一张按分区 id 分派的表，页面只补 h1 与错误边界。
  const body = sectionBody(active, {
    personal,
    machine,
    connectionRuntime,
    reportDirty: setDirty,
    adminKey, reportMailDraft: reportDraft, switchTab: requestLeave,
    manageAssistants: onManageAssistants,
    openRuntimeConnections: runtime => { setConnectionRuntime(runtime ?? null); onSection('connections') },
    startWorkspace: onStartWorkspace
  })
  useEffect(() => {
    if (!jump || active !== 'preferences') return
    const target = pane.current?.querySelector<HTMLElement>(jump.selector)
    if (!target) return
    target.scrollIntoView?.({ block: 'center' })
    target.tabIndex = -1
    target.focus({ preventScroll: true })
    return () => { target.removeAttribute('tabindex') }
  }, [active, jump])
  function go(next: SettingsSectionId) {
    chooseSettingsSection({
      dirty: unsaved, current: active, next,
      close: () => {
        setNavOpen(false)
        const selector = next === 'preferences' ? preferenceAnchor(query) : null
        setJump(selector ? { selector } : null)
        setQuery('')
      },
      switchTo: () => onSection(next),
      ask: askLeave
    })
  }
  return <div className="ln-settings">
    <SettingsSidebar sections={sections} current={active} query={query} onQuery={setQuery} onSelect={go} open={navOpen} onOpenChange={setNavOpen}/>
    <main key={active} className="ln-settings-body" ref={pane} inert={phone && navOpen} aria-label={t('设置：{0}', t(definition.title))}>
      <div className="ln-settings-content">
        {!phone && <h1 className="ln-settings-title">{t(definition.title)}</h1>}
        <SectionErrorBoundary key={`${active}:${retryEpoch}`} title={definition.title} onRetry={() => setRetryEpoch(value => value + 1)}>
          {body}
        </SectionErrorBoundary>
      </div>
    </main>
    <ConfirmDialog open={pendingLeave !== null} title={leaveTitle} theme={theme} danger
      description={mailRequest ? t('离开不会取消已提交的请求，操作结果将不再显示。')
        : busyOnly ? t('个人资料里还有操作在进行中；离开后这次操作的结果不会再显示。') : t('还有未保存的修改。')}
      cancelLabel={t('继续编辑')} confirmLabel={busyOnly || mailRequest ? t('仍然离开') : mail ? t('放弃修改') : t('放弃修改并关闭')}
      onCancel={keepEditing} onConfirm={confirmLeave}/>
  </div>
}

/** 分区正文的装配入参：页面持有的状态加上透传的业务回调，分派函数自己不再碰 props。 */
type SectionSlot = {
  personal: SettingsPersonalProps
  machine: SettingsMachineProps
  /** 「运行端 › 查看能力」选中的引擎，作为「连接」分区的初始筛选。 */
  connectionRuntime: ProductRuntimeKind | null
  reportDirty(dirty: boolean): void
  adminKey: string | null
  reportMailDraft(state: AccountDraftState): void
  switchTab(leave: () => void): void
  manageAssistants(): void
  openRuntimeConnections(runtime: ProductRuntimeKind | undefined): void
  startWorkspace(value: WorkspaceSelection): void
}

/** 10 个分区 → 分区组件的一张分派表。每个 case 只做装配，不读页面其余状态。 */
function sectionBody(section: SettingsSectionId, slot: SectionSlot): ReactNode {
  switch (section) {
    case 'users': {
      // 管理台只在 Web 所有者那里有端口；没有端口时这一区本来也到不了（见 availableSettingsSection）。
      const admin = slot.personal.environment.admin
      return admin && slot.adminKey ? <AdminConsole key={slot.adminKey} port={admin}
        onMailDraftChange={slot.reportMailDraft} onSwitch={slot.switchTab}/> : null
    }
    case 'account': return slot.personal.environment.account
      ? <AccountTabs personal={slot.personal} port={slot.personal.environment.account} onSwitch={slot.switchTab}/>
      : <AccountSection {...slot.personal}/>
    case 'preferences': return <PreferencesSection {...slot.personal}/>
    case 'memory': return <MemorySection {...slot.personal}/>
    case 'diagnostics': return <DiagnosticsSection {...slot.personal}/>
    case 'about': return <AboutSection {...slot.personal}/>
    case 'workspace': return <WorkspaceDirectorySection environment={slot.machine.environment} theme={slot.machine.theme} onStart={slot.startWorkspace}/>
    case 'runtime': return <RuntimeSection {...slot.machine} onConnections={slot.openRuntimeConnections} onManageAssistants={slot.manageAssistants}/>
    case 'connections': return <ConnectionsSection {...slot.machine} initialRuntime={slot.connectionRuntime} onDirtyChange={slot.reportDirty}/>
    case 'devices': return <DeviceSection {...slot.machine}/>
  }
}

/** 已退役：「发成员 Token」的旧云账号区不再挂载（Web 账号改用 `AuthAccountSection`，
 * 成员邀请与停用改用 `AdminConsole`，发的是邀请链接而不是可登录口令）。
 * 下面这组导出保留仅为兼容旧引用。
 *
 * 「账户」里的云账号端口：Desktop 不注入 `cloudPeople`，所以这块在桌面版整块不出现。
 * 读取、新建、移除三个能力缺一个就整块不画——只读名册不叫管理，也不该让人以为能新建。 */
export function cloudAccountsPort(environment: BusinessEnvironment): CloudPeopleApi | null {
  const value: unknown = environment.cloudPeople
  if (!value || typeof value !== 'object') return null
  const port = value as Partial<CloudPeopleApi>
  const usable = typeof port.users === 'function' && typeof port.createUser === 'function' && typeof port.removeUser === 'function'
  // 管理别人的账号是所有者的动作：Host 没这么说，本页就不给入口，而不是画一个点下去必然被拒的按钮。
  return usable && port.current?.role === 'owner' ? port as CloudPeopleApi : null
}

/** 账号规则与 Host 的 `valid_cloud_user_id` 同一条（小写字母/数字/`-`，最长 64 字节）；显示名与
 * Host 的设备标签同一条（trim 后非空、字符数 ≤ 60）。这里只挡住 Host 一定会拒的输入，
 * 重名、保留字和容量仍由 Host 裁决。 */
const CLOUD_USER_ID = /^[a-z0-9-]{1,64}$/
const CLOUD_DISPLAY_NAME_MAX = 60
export function cloudAccountProblem(draft: { userId: string; displayName: string }): string {
  if (!CLOUD_USER_ID.test(draft.userId.trim())) return '账号只能用小写字母、数字和 -，最长 64 个字符。'
  const displayName = draft.displayName.trim()
  if (!displayName) return '请填写显示名。'
  if ([...displayName].length > CLOUD_DISPLAY_NAME_MAX) return `显示名最多 ${CLOUD_DISPLAY_NAME_MAX} 个字符。`
  return ''
}

/** 读失败的三句人话不经过语言目录：它们要存进状态里跟每次结果一起比较，不是渲染时才拼的文案。 */
const CLOUD_READ_FAILED = '读取云账号失败。'
const CLOUD_CREATE_FAILED = '新建账号未完成，请重试。'
const CLOUD_REMOVE_FAILED = '移除账号未完成，请重试。'

/** `users === null` = 还没有任何 Host 答复落地；第一次读不到与之后的刷新失败是两件事。 */
type CloudAccountListState = { users: CloudUser[] | null; readError: string; refreshError: string }
const NO_CLOUD_ACCOUNTS: CloudAccountListState = { users: null, readError: '', refreshError: '' }
type CloudAccountRead = { ok: true; users: CloudUser[] } | { ok: false; message: string }
function applyCloudAccountRead(current: CloudAccountListState, result: CloudAccountRead): CloudAccountListState {
  if (result.ok) return { users: result.users, readError: '', refreshError: '' }
  if (current.users) return { users: current.users, readError: '', refreshError: result.message }
  return { users: null, readError: result.message, refreshError: '' }
}

/**
 * Owner 的云账号管理：新建（一次性口令）、移除与名册读取。
 *
 * 边界：Host 是唯一权威——这里只发三条固定请求，写成功后一律重读 Host 的名册，不在本地
 * 删行或乐观加行。口令只有一个出口，就是 `issued` 这一个状态：关闭卡片、再建下一个人、
 * 离开本分区或卸载组件都让它消失；本组件不写 localStorage/sessionStorage、不写 URL、
 * 不打日志，所以「只显示一次」是这份状态的形状，而不是一句提醒。
 * 文案：与同属边界云人员的 RoomDialog 人员区一致，这里直接用中文源文。把这段写进
 * `locales/en.json` 是另一件事（那份目录不在本文件范围），所以这里不调 `t`：
 * `interface-language-catalog.test.ts` 会要求每个 `t('中文')` 键都有英文条目，
 * 没有条目时就不应先把键注册进去。
 */
export function CloudAccountsSection({ environment, theme }: { environment: BusinessEnvironment; theme: 'day' | 'night' }) {
  const port = useMemo(() => cloudAccountsPort(environment), [environment])
  const [list, setList] = useState<CloudAccountListState>(NO_CLOUD_ACCOUNTS)
  const [draft, setDraft] = useState({ userId: '', displayName: '' })
  const [formError, setFormError] = useState('')
  const [creating, setCreating] = useState(false)
  const [issued, setIssued] = useState<CloudUserCreation | null>(null)
  const [copied, setCopied] = useState<'idle' | 'done' | 'failed'>('idle')
  const [confirming, setConfirming] = useState<CloudUser | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const [removeError, setRemoveError] = useState('')
  const alive = useRef(true)
  // 只有最新一次读取能落回 state；写入成功推进 epoch，把它们之前发出的响应整条作废。
  const ticket = useRef(0)
  // 写入互斥：一次只发一条 Host 写入，写的时候也不再发新的读取。
  const writing = useRef(false)

  const read = useCallback(async () => {
    if (!port || writing.current) return
    const mine = ++ticket.current
    try {
      const users = await port.users()
      if (!alive.current || mine !== ticket.current) return
      setList(current => applyCloudAccountRead(current, { ok: true, users }))
    } catch (cause) {
      if (!alive.current || mine !== ticket.current) return
      const message = cause instanceof Error && cause.message ? cause.message : CLOUD_READ_FAILED
      setList(current => applyCloudAccountRead(current, { ok: false, message }))
    }
  }, [port])

  // StrictMode 的 setup-cleanup-setup 是安全的：每次 setup 把 alive 置回 true，上一轮的
  // 迟到响应被 alive/ticket 两道判断挡在外面。
  useEffect(() => {
    if (!port) return
    alive.current = true
    void read()
    return () => { alive.current = false }
  }, [port, read])

  const create = useCallback(async () => {
    if (!port || writing.current) return
    const problem = cloudAccountProblem(draft)
    setFormError(problem)
    if (problem) return
    writing.current = true
    setCreating(true)
    let created: CloudUserCreation | null = null
    try {
      created = await port.createUser({ userId: draft.userId.trim(), displayName: draft.displayName.trim() })
    } catch (cause) {
      if (alive.current) setFormError(cause instanceof Error && cause.message ? cause.message : CLOUD_CREATE_FAILED)
    } finally {
      writing.current = false
      if (alive.current) setCreating(false)
    }
    if (!alive.current || created === null) return
    // 口令落进唯一持有者 `issued`，随后立刻清空草稿；没有任何路径把它再写回输入框或存储。
    setIssued(created); setCopied('idle'); setDraft({ userId: '', displayName: '' }); setFormError('')
    ticket.current++
    void read()
  }, [draft, port, read])

  const copy = useCallback(async () => {
    if (!issued) return
    const ok = await writeClipboardText(issued.token)
    if (alive.current) setCopied(ok ? 'done' : 'failed')
  }, [issued])

  const remove = useCallback(async () => {
    const target = confirming
    if (!port || !target || writing.current) return
    writing.current = true
    setRemoving(target.id); setRemoveError('')
    let done = false
    try {
      await port.removeUser(target.id)
      done = true
    } catch (cause) {
      // 失败留在确认框里：目标没变，用户看到的不是「成功」，名册也保持上一批真值。
      if (alive.current) setRemoveError(cause instanceof Error && cause.message ? cause.message : CLOUD_REMOVE_FAILED)
    } finally {
      writing.current = false
      if (alive.current) setRemoving(null)
    }
    if (!alive.current || !done) return
    setConfirming(null)
    // 移除的正好是刚建出来、还在展示口令的那个账号：卡片连同口令一起消失，不让它变成一张死名单。
    if (issued?.user.id === target.id) { setIssued(null); setCopied('idle') }
    ticket.current++
    void read()
  }, [confirming, issued, port, read])

  if (!port) return null
  const users = list.users ?? []
  const selfId = port.current?.id ?? ''
  const busy = creating || removing !== null
  return <section className="ln-settings-rows ln-settings-inset ln-cloud-accounts" aria-label="云账号">
    <div className="ln-panel-title">
      <div><h3>云账号</h3><small>只有所有者能新建或移除账号；新建后的一次性口令只显示一次。</small></div>
      <button type="button" className="ln-action" disabled={busy} onClick={() => { void read() }}>重新读取</button>
    </div>
    {list.refreshError && <FormMessage error>刷新失败，保留上次结果。 {list.refreshError}</FormMessage>}
    {issued && <div className="ln-review-card" data-cloud-issued="">
      <h3>已新建「{issued.user.displayName}」</h3>
      <p>{uiAttribute('这串口令只显示这一次。现在复制给 Ta，关掉这张卡片后 LOOM 服务不会再交回它。')}</p>
      <pre>{issued.token}</pre>
      <div className="ln-form-actions">
        <small aria-live="polite">{copied === 'done' ? '已复制到剪贴板。' : copied === 'failed' ? '复制未成功，请手动选中口令再复制。' : '口令不写进本机存储，也不进日志。'}</small>
        <button type="button" className="ln-action" onClick={() => { void copy() }}>{copied === 'done' ? '再次复制' : '复制口令'}</button>
        <button type="button" className="ln-action is-primary" onClick={() => { setIssued(null); setCopied('idle') }}>我已保存，关闭</button>
      </div>
    </div>}
    <div className="ln-field-grid">
      <label className="ln-field"><span>账号</span><input value={draft.userId} autoComplete="off" spellCheck={false} disabled={busy} aria-label="新账号的账号" placeholder="例如 lin"
        onChange={event => setDraft(current => ({ ...current, userId: event.target.value }))}/></label>
      <label className="ln-field"><span>显示名</span><input value={draft.displayName} autoComplete="off" spellCheck={false} disabled={busy} aria-label="新账号的显示名" placeholder="例如 林木"
        onChange={event => setDraft(current => ({ ...current, displayName: event.target.value }))}/></label>
    </div>
    {formError && <FormMessage error>{formError}</FormMessage>}
    <footer className="ln-form-actions">
      <small>{uiAttribute('账号只允许小写字母、数字和 -；重名与容量由 LOOM 服务裁决。')}</small>
      <button type="button" className="ln-action is-primary" disabled={busy} onClick={() => { void create() }}>{creating ? '新建中…' : '新建账号'}</button>
    </footer>
    {list.users === null
      ? list.readError
        ? <div className="ln-native-empty" role="alert">
          <Icon name="people" size={28}/>
          <strong>账号列表读取失败</strong>
          <p>{list.readError}</p>
          <button type="button" className="ln-action" onClick={() => { void read() }}>重新读取</button>
        </div>
        : <p className="ln-native-help" aria-busy="true">正在读取云账号…</p>
      : users.map(user => <article className="ln-native-resource" key={user.id} data-cloud-user={user.id}>
        <span className="ln-native-type"><Avatar name={user.displayName} size={26}/></span>
        <div className="ln-native-resource-copy">
          <strong>{user.displayName}</strong>
          <p>{user.id}{user.role === 'owner' ? ' · 所有者' : ''}</p>
        </div>
        {user.id === selfId
          ? <small>当前登录</small>
          : <button type="button" className="ln-action" aria-disabled={removing !== null || undefined}
            onClick={() => { if (removing !== null) return; setRemoveError(''); setConfirming(user) }}>{removing === user.id ? '移除中…' : '移除账号'}</button>}
      </article>)}
    <p className="ln-native-help">{uiAttribute('账号名册来自 LOOM 服务。移除账号后它不能再登录这份 LOOM 服务；群里是否还留着它的成员记录由 LOOM 服务裁决。')}</p>
    <SurfaceDialog open={confirming !== null} title="移除这个云账号？" description={uiAttribute('它不能再登录这份 LOOM 服务，这个操作不能撤销。')}
      theme={theme} className="ln-room-dialog" onClose={() => { if (removing === null) setConfirming(null) }}>
      <div className="ln-room-content">{confirming && <>
        <div className="ln-review-card">
          <h3>{confirming.displayName}</h3>
          <p>{confirming.id}</p>
          <small>{confirming.role === 'owner' ? '所有者' : '成员'}</small>
        </div>
        {removeError && <FormMessage error>{removeError}</FormMessage>}
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" disabled={removing !== null} onClick={() => setConfirming(null)}>取消</button>
          <button type="button" className="ln-action is-danger" disabled={removing !== null} onClick={() => { void remove() }}>{removing !== null ? '移除中…' : '移除账号'}</button>
        </footer>
      </>}</div>
    </SurfaceDialog>
  </section>
}

/** 当前分区只记在本地：@contracts 的 `SettingsSection` 枚举还没有账户/工作目录/设备/连接
 * 这些 id，把它写进 Core 是另一个批次的事；存储被禁（隐私模式等）也不许打断切换。 */
function useRememberedSection(section: SettingsSectionId): void {
  useEffect(() => {
    writeStoredSettingsSection(settingsStorage(), section)
  }, [section])
}

/** 把本页的未保存 guard 借给宿主：注册只依赖脏标记，卸载时一定归还 null，
 * 宿主才不会拿着过期的 guard 拦下已经干净的离开。 */
function useLeaveGuard(dirty: boolean, register: ((guard: SettingsLeaveGuard | null) => void) | undefined, ask: (leave: () => void, keep?: () => void) => void): void {
  useLayoutEffect(() => {
    register?.((leave, keep) => guardSettingsLeave(dirty, leave, next => ask(next, keep)))
    return () => register?.(null)
  }, [dirty, register, ask])
}

/** 分区级错误边界：一个分区抛错只影响这一区，侧栏与其它分区照常可用；「重试」清错并
 * 通过代次重挂当前分区。class 组件用不了 hook，所以走 `uiAttribute` 读同一份语言目录。 */
export class SectionErrorBoundary extends Component<{ title: string; onRetry(): void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(error: unknown) { console.error('设置分区渲染失败', error instanceof Error ? error.message : error) }
  render() {
    if (!this.state.failed) return this.props.children
    return <FormMessage error>
      <strong>{uiAttribute('{0}暂时打不开', uiAttribute(this.props.title))}</strong>
      {' '}{uiAttribute('其他设置仍然可用；重试只重新加载这一区。')}{' '}
      <button type="button" className="ln-action" onClick={() => { this.setState({ failed: false }); this.props.onRetry() }}>{uiAttribute('重试')}</button>
    </FormMessage>
  }
}
