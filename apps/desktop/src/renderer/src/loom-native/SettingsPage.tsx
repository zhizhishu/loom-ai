// LOOM 设置工作台的组装层，属 LOOM 自有实现。
// 浮层与分区交互参考 rokbot packages/web-ui/src/components/settings/SettingsModal.tsx:319-445
// Copyright (c) 2026 rokbot contributors · MIT；沿用 LOOM 的 ConfirmDialog 和离开确认。
// 页面管理分区导航、搜索定位、未保存改动与错误边界。业务内容和 Host 读写留给各分区。
// 「账户」仅在 Web 接线注入 `account` 端口时分栏；管理分区只对注入 `admin` 的 Web 所有者开放。
import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { WorkspaceSelection } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { uiAttribute, useInterfaceLanguage, useUiText } from '../interface-language'
import { prefersReducedMotion, usePrefersReducedMotion } from '../reduced-motion'
import type { AgentProfile } from './types'
import { ConfirmDialog, FormMessage } from './Controls'
import { SETTINGS_NAV_PANEL_ID, SettingsSidebar, usePhoneSettingsNav, useSettingsScrollHint } from './SettingsSidebar'
import { Icon } from './icons'
import { SETTINGS_SEARCH_TABS, settingsSearchAnchor, settingsSearchHits, type SettingsSearchItem } from './settings-sidebar-search'
import { pairedDevicesPort } from './PairedDevicesSection'
import { SettingRow, SettingsSection } from './SettingsPrimitives'
import { availableSettingsSection, DEFAULT_SETTINGS_SECTION, resolveSettingsSection, settingsSectionDef, settingsStorage, visibleSettingsSections, writeStoredSettingsSection, type SettingsSectionId } from './settings-sections'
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

/** 不改变按钮或选项卡的 Tab 顺序；仅在定位期间让普通标题也能接收焦点。 */
export function highlightSettingsTarget(target: HTMLElement, reducedMotion: boolean, onExpire?: () => void) {
  const temporary = target.tabIndex < 0 && !target.hasAttribute('tabindex')
  if (temporary) target.tabIndex = -1
  target.classList.add('is-search-highlight')
  target.scrollIntoView?.({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' })
  target.focus({ preventScroll: true })
  const clear = () => {
    target.classList.remove('is-search-highlight')
    if (temporary) target.removeAttribute('tabindex')
  }
  const timer = setTimeout(() => { clear(); onExpire?.() }, 1600)
  return () => { clearTimeout(timer); clear() }
}

type SearchJump = { section: SettingsSectionId; selector: string; tab?: SettingsSearchItem['tab'] }

/** Only explicit item hits carry a tab. Route through its normal handler (including
 * the mail/profile/MCP leave guard), never through the destination action itself. */
function revealSettingsAnchor(root: HTMLElement, { selector, tab }: SearchJump) {
  const trigger = () => tab ? root.querySelector<HTMLButtonElement>(SETTINGS_SEARCH_TABS[tab]) : null
  const selected = (button: HTMLElement) => button.matches('[aria-pressed="true"], [aria-selected="true"]')
  let target: HTMLElement | null = null
  let clearHighlight: (() => void) | undefined
  const observer = new MutationObserver(locate)
  const timeout = setTimeout(() => observer.disconnect(), 4000)
  function locate() {
    if (target?.isConnected) return
    const button = trigger()
    if (button && !selected(button)) return
    target = root.querySelector<HTMLElement>(selector)
    if (!target) return
    clearTimeout(timeout)
    clearHighlight?.()
    clearHighlight = highlightSettingsTarget(target, prefersReducedMotion(), () => observer.disconnect())
  }
  observer.observe(root, { childList: true, subtree: true, attributeFilter: ['aria-pressed', 'aria-selected'] })
  const button = trigger()
  if (button && !button.disabled && !selected(button)) {
    // Radix manual tabs use keydown/mousedown rather than click. Never repeat a
    // request on mutation: the user may have declined the draft confirmation.
    if (button.closest('.ln-account-tabs')) button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    else button.click()
  }
  locate()
  return () => { observer.disconnect(); clearTimeout(timeout); clearHighlight?.() }
}

/** The shared sidebar owns one search input and the mobile focus trap. Place a
 * portal immediately after its label so DOM, visual and Tab order stay identical. */
function SearchHitList({ root, hits, onChoose }: {
  root: RefObject<HTMLDivElement | null>
  hits: readonly SettingsSearchItem[]
  onChoose(hit: SettingsSearchItem): void
}) {
  const t = useUiText()
  const en = useInterfaceLanguage() === 'en'
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const label = root.current?.querySelector('.ln-settings-search')
    if (!label) return
    const container = label.ownerDocument.createElement('div')
    container.dataset.slot = 'settings-search-hits'
    label.after(container)
    setSlot(container)
    return () => container.remove()
  }, [root])
  return slot && createPortal(<div className="ln-settings-hits" role="group" aria-label={en ? 'Matching settings' : '匹配设置项'}>
    {hits.map(hit => <button key={hit.id} type="button" className="ln-settings-hit" data-settings-hit={hit.id}
      title={en ? hit.hintEn : hit.hintZh} onClick={() => onChoose(hit)}>
      <strong>{en ? hit.labelEn : hit.labelZh}</strong>
      <small>{t(settingsSectionDef(hit.sectionId).title)}</small>
    </button>)}
  </div>, slot)
}

// Motion follows the existing system/application preference. Show its effective
// state without inventing a second preference store or overriding the OS.
function MotionStatus() {
  const en = useInterfaceLanguage() === 'en'
  const reduced = usePrefersReducedMotion()
  return <SettingsSection id="settings-motion">
    <SettingRow title={en ? 'Interface motion' : '界面动效'} description={en ? 'Respects reduced motion settings' : '遵循系统和应用的减少动态效果设置'}>
      <span className="ln-settings-value">{reduced ? (en ? 'Reduced' : '已减少') : (en ? 'Standard' : '标准')}</span>
    </SettingRow>
  </SettingsSection>
}

/** 一份分区内容：桌面设置浮层和手机全屏面板共用同一条离开路径。
 * 导航随部署显示，手机分区选择器只在切换成功后收起。
 *
 * 导航里画哪些分区由部署决定：桌面端 9 个，注入了管理端口的 Web 所有者 10 个（多一个「用户与权限」）。
 */
export function SettingsPage({
  section: requestedSection, onSection, environment, agents, modelAgent, onRuntimeSaved, theme, onTheme, threadId,
  onLogout, onRefreshWorkspace, onManageAssistants, onStartWorkspace, onChanged, onLeaveGuard
}: SettingsPageProps) {
  const t = useUiText()
  const [query, setQuery] = useState('')
  // 手机分区面板默认收起；桌面档的 CSS 不看这个值。
  const [navOpen, setNavOpen] = useState(false)
  const phone = usePhoneSettingsNav()
  const toggleRef = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(false)
  const bodyScroll = useSettingsScrollHint()
  // 收起后先归还焦点；若从搜索结果进入，再由定位逻辑聚焦命中控件。
  useEffect(() => {
    if (wasOpen.current && !navOpen) toggleRef.current?.focus()
    wasOpen.current = navOpen
  }, [navOpen])
  const [jump, setJump] = useState<SearchJump | null>(null)
  const root = useRef<HTMLDivElement>(null)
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
  const hits = useMemo(() => settingsSearchHits(query, sections).filter(hit => {
    switch (hit.id) {
      case 'security': case 'logins': return !!environment.account
      case 'shares': return !!environment.account && !!environment.shares
      case 'signout': return !!onLogout
      case 'window': return !!environment.desktop?.windowClose
      case 'quick-ask': return !!(environment.desktop?.quickAskShortcut || environment.desktop?.quickAskFloat)
      case 'sessions': return pairedDevicesPort(environment) !== null
      case 'push': case 'bark': return !!environment.client?.pushNotifications
      case 'thinking': return !!modelAgent?.runtimeConfiguration && modelAgent.executionAvailability?.location !== 'remote' && !!onRuntimeSaved
      case 'audit': return !!adminPort?.listAudit
      default: return true
    }
  }), [query, sections, environment, onLogout, modelAgent, onRuntimeSaved, adminPort])
  // 与地址栏、上次打开的分区共用别名表，插件页仍以 connections 通知宿主。
  const section = resolveSettingsSection(requestedSection)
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
    setJump(current => current?.section === active ? current : null)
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
    pluginJump: jump?.section === 'connections' ? jump : null,
    reportDirty: setDirty,
    adminKey, reportMailDraft: reportDraft, switchTab: requestLeave,
    manageAssistants: onManageAssistants,
    openRuntimeConnections: runtime => { setConnectionRuntime(runtime ?? null); onSection('connections') },
    startWorkspace: onStartWorkspace
  })
  useEffect(() => {
    if (!jump || jump.section !== active || !pane.current) return
    return revealSettingsAnchor(pane.current, jump)
  }, [active, jump])
  function go(next: SettingsSectionId, hit?: SettingsSearchItem) {
    chooseSettingsSection({
      dirty: unsaved, current: active, next,
      close: () => {
        setNavOpen(false)
        const selector = hit?.selector ?? settingsSearchAnchor(next, query)
        setJump(selector ? { section: next, selector, tab: hit?.tab } : null)
        setQuery('')
      },
      switchTo: () => onSection(next),
      ask: askLeave
    })
  }
  function onSearchKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!hits.length || event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    const fromInput = target.matches('.ln-settings-search input')
    const fromHit = target.closest<HTMLButtonElement>('[data-settings-hit]')
    if (!fromInput && !fromHit) return
    const panel = target.closest('.ln-settings-panel')
    if (!panel) return
    if (event.key === 'Escape' && fromHit) {
      event.stopPropagation()
      if (navOpen) setNavOpen(false)
      else panel.querySelector('input')?.focus()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return
    // Handle the direct results before the sidebar's section-only key bindings.
    event.preventDefault()
    event.stopPropagation()
    const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-settings-hit]'))
    if (event.key === 'Enter') { (fromHit ?? buttons[0])?.click(); return }
    const down = event.key === 'ArrowDown'
    const index = fromHit ? buttons.indexOf(fromHit) + (down ? 1 : -1) : down ? 0 : buttons.length - 1
    const next = buttons[index] ?? panel.querySelector('input')
    next?.focus()
    next?.scrollIntoView?.({ block: 'nearest' })
  }
  return <div className="ln-settings" ref={root} onKeyDownCapture={onSearchKey}>
    <SettingsSidebar sections={sections} current={active} query={query} onQuery={value => { setJump(null); setQuery(value) }} onSelect={go} open={navOpen} onOpenChange={setNavOpen}/>
    {hits.length > 0 && <SearchHitList root={root} hits={hits} onChoose={hit => go(hit.sectionId, hit)}/>}
    <div className="ln-settings-pane" inert={phone && navOpen}>
      <header className={phone ? 'ln-settings-current' : 'ln-settings-header'}>
        <h1 className="ln-settings-title">{t(definition.title)}</h1>
        <button type="button" ref={toggleRef} className="ln-settings-toggle" aria-expanded={navOpen}
          aria-controls={SETTINGS_NAV_PANEL_ID} aria-label={navOpen ? t('收起设置分区') : t('展开设置分区')}
          onClick={() => setNavOpen(!navOpen)}>
          <Icon name="down" size={16}/>
        </button>
      </header>
      <main key={active} className="ln-settings-body" ref={pane} onScroll={bodyScroll} aria-label={t('设置：{0}', t(definition.title))}>
        <div className={active === 'users' ? 'ln-settings-content ln-cloud-accounts' : 'ln-settings-content'}>
          <SectionErrorBoundary key={`${active}:${retryEpoch}`} title={definition.title} onRetry={() => setRetryEpoch(value => value + 1)}>
            {body}
          </SectionErrorBoundary>
        </div>
      </main>
    </div>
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
  pluginJump: { selector: string } | null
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
    case 'preferences': return <><PreferencesSection {...slot.personal}/><MotionStatus/></>
    case 'memory': return <MemorySection {...slot.personal}/>
    case 'diagnostics': return <DiagnosticsSection {...slot.personal}/>
    case 'about': return <AboutSection {...slot.personal}/>
    case 'workspace': return <WorkspaceDirectorySection environment={slot.machine.environment} theme={slot.machine.theme} onStart={slot.startWorkspace}/>
    case 'runtime': return <RuntimeSection {...slot.machine} onConnections={slot.openRuntimeConnections} onManageAssistants={slot.manageAssistants}/>
    case 'connections': return <ConnectionsSection {...slot.machine} initialRuntime={slot.connectionRuntime} searchJump={slot.pluginJump}
      onManageAssistants={slot.manageAssistants} onDirtyChange={slot.reportDirty}/>
    case 'devices': return <DeviceSection {...slot.machine}/>
  }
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
