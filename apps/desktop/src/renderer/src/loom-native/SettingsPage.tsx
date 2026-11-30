// LOOM 设置工作台的组装层，属 LOOM 自有实现。
// 职责边界：本文件只负责四件事——持有当前分区与手机分区面板的开合、把「未保存改动」
// （连接草稿与个人资料草稿）的离开 guard 借给宿主（轨道/会话等离开路径都要先问过）、为每个分区画全页唯一的 h1 并套上
// 只重载本区的错误边界、把「运行端」里点开的引擎带进「连接」分区。分区内容一律由
// SettingsPersonal / SettingsMachine 及其引用的业务模块提供，本页不自己读写 Host。
import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { WorkspaceSelection } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { uiAttribute, useUiText } from '../interface-language'
import type { AgentProfile } from './types'
import { SurfaceDialog } from './Controls'
import { SettingsSidebar } from './SettingsSidebar'
import { settingsSectionDef, writeStoredSettingsSection, SETTINGS_SECTIONS, type SettingsSectionId } from './settings-sections'
import {
  AboutSection, AccountSection, DiagnosticsSection, MemorySection, NotificationsSection, PreferencesSection, ShortcutsSection,
  type AccountDraftState, type SettingsPersonalProps
} from './SettingsPersonal'
import { ConnectionsSection, DeviceSection, RuntimeSection, WorkspaceDirectorySection, type SettingsMachineProps } from './SettingsMachine'
import type { ProductRuntimeKind } from './runtime-setup-service'
import type { SettingsLeaveGuard } from './settings-navigation'
export type { SettingsLeaveGuard } from './settings-navigation'
import './settings-page.css'

export type SettingsPageProps = {
  /** 当前显示的分区。由调用方持有，保证轨道入口和本页看到的是同一个分区。 */
  section: SettingsSectionId
  onSection(section: SettingsSectionId): void
  environment: BusinessEnvironment
  agents: AgentProfile[]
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

/**
 * 窗口内的设置页：窗口栏与图标轨道保持不动，分区列表是框架的第一列，分区正文在第二列
 * 里滚动。两个宽度档共用同一份 DOM：≥761px 恒两栏；≤760px 时分区列表收起成一行
 * 「当前分区 + 展开按钮」，搜索和全部 11 个分区都在可展开的面板里（`SettingsSidebar` 与
 * `settings-page.css` 的手机分支）。面板的开合状态由本页持有，这样收起永远能和
 * `guardSettingsLeave` 走同一条路径。
 */
export function SettingsPage({
  section, onSection, environment, agents, theme, onTheme, threadId,
  onLogout, onRefreshWorkspace, onManageAssistants, onStartWorkspace, onChanged, onLeaveGuard
}: SettingsPageProps) {
  const t = useUiText()
  const [query, setQuery] = useState('')
  // 手机分区面板默认收起；桌面档的 CSS 不看这个值。
  const [navOpen, setNavOpen] = useState(false)
  // 本页持有的两处未保存状态：「连接」分区里写到一半的 MCP 连接（McpConnections 上报），
  // 与「账户」分区里未保存的个人资料草稿（编辑器上报，含正在进行的保存/读图）。
  // 两者都只是本页的内部状态，不进 Host、不进 RPC。
  const [dirty, setDirty] = useState(false)
  const [accountDraft, setAccountDraft] = useState<AccountDraftState>({ dirty: false, busy: false })
  const [pendingLeave, setPendingLeave] = useState<PendingLeave | null>(null)
  const pendingLeaveRef = useRef<PendingLeave | null>(null)
  // 错误边界「重试」用的代次：只重挂当前分区，不动侧栏。
  const [retryEpoch, setRetryEpoch] = useState(0)
  // 「运行端 › 查看能力」点开的引擎，带进「连接」分区当初始筛选。
  const [connectionRuntime, setConnectionRuntime] = useState<ProductRuntimeKind | null>(null)
  const definition = settingsSectionDef(section)

  const resetLeaveState = useCallback(() => {
    setDirty(false)
    setAccountDraft(current => current.dirty || current.busy ? { dirty: false, busy: false } : current)
  }, [])
  // 同一份草稿状态只采纳真的变化：编辑器每次渲染都会上报，相同事实不触发重渲染（也就不会回环）。
  const reportAccountDraft = useCallback((next: AccountDraftState) => {
    setAccountDraft(current => current.dirty === next.dirty && current.busy === next.busy ? current : next)
  }, [])
  // 两处未保存状态任一存在，本页就有东西会在导航时丢掉：未保存草稿与在飞的写入都算。
  const unsaved = dirty || accountDraft.dirty || accountDraft.busy
  // 离开的原因不同，「放弃什么」也不同：个人资料草稿与连接草稿不能共用一句不准确的话。
  const leaveTitle = accountDraft.dirty
    ? t('放弃未保存的个人资料修改？')
    : accountDraft.busy
      ? t('个人资料还有操作在进行中，仍要离开吗？')
      : t('放弃未保存的连接修改？')
  // 只是「个人资料里有一次操作还在飞」：没有草稿可丢，对话框不能拿「还有未保存的修改」当正文。
  const busyOnly = accountDraft.busy && !accountDraft.dirty && !dirty
  // 两个分支共用同一条离开路径：清掉待定动作、归还干净状态，再执行宿主给的 leave。
  const confirmLeave = () => {
    const pending = pendingLeaveRef.current
    pendingLeaveRef.current = null
    setPendingLeave(null)
    resetLeaveState()
    pending?.leave()
  }
  const keepEditing = () => {
    const pending = pendingLeaveRef.current
    pendingLeaveRef.current = null
    setPendingLeave(null)
    pending?.keep?.()
  }
  useEffect(() => () => { pendingLeaveRef.current?.keep?.() }, [])

  useRememberedSection(section)
  // 换到新分区时清掉脏标记：能走到这里说明离开已经被确认（草稿已放弃）或本来就没有。
  useEffect(() => {
    resetLeaveState()
    if (section !== 'connections') setConnectionRuntime(null)
  }, [section, resetLeaveState])

  const askLeave = useCallback((leave: () => void, keep?: () => void) => {
    pendingLeaveRef.current?.keep?.()
    const pending = { leave, keep }
    pendingLeaveRef.current = pending
    setPendingLeave(pending)
  }, [])
  useLeaveGuard(unsaved, onLeaveGuard, askLeave)

  const personal: SettingsPersonalProps = {
    environment, agents, theme, onTheme, onLogout, onRefreshWorkspace,
    onConnections: () => onSection('connections'), onRuntime: () => onSection('runtime'),
    onAccountDraftChange: reportAccountDraft
  }
  const machine: SettingsMachineProps = { environment, theme, threadId, onChanged }
  // 分区正文的唯一出口：一张按分区 id 分派的表，页面只补 h1 与错误边界。
  const body = sectionBody(section, {
    personal,
    machine,
    connectionRuntime,
    reportDirty: setDirty,
    manageAssistants: onManageAssistants,
    openRuntimeConnections: runtime => { setConnectionRuntime(runtime ?? null); onSection('connections') },
    startWorkspace: onStartWorkspace
  })
  const go = (next: SettingsSectionId) => {
    chooseSettingsSection({
      dirty: unsaved, current: section, next,
      close: () => setNavOpen(false),
      switchTo: () => onSection(next),
      ask: askLeave
    })
  }
  return <div className="ln-settings">
    <SettingsSidebar sections={SETTINGS_SECTIONS} current={section} query={query} onQuery={setQuery} onSelect={go} open={navOpen} onOpenChange={setNavOpen}/>
    <main className="ln-settings-body" aria-label={t('设置：{0}', t(definition.title))}>
      <div className="ln-settings-content">
        {/* 每个分区自带页头的时代已经结束：全页只有这里一个 h1，分区内部从 h2 往下排。 */}
        <h1 className="ln-settings-title">{t(definition.title)}</h1>
        <SectionErrorBoundary key={`${section}:${retryEpoch}`} title={definition.title} onRetry={() => setRetryEpoch(value => value + 1)}>
          {body}
        </SectionErrorBoundary>
      </div>
    </main>
    <SurfaceDialog open={pendingLeave !== null} title={leaveTitle} theme={theme} onClose={keepEditing} className="ln-room-dialog">
      <div className="ln-unsaved-notice" role="alert">
        <span>{busyOnly
          ? t('个人资料里还有操作在进行中；离开后这次操作的结果不会再显示。')
          : t('还有未保存的修改。')}</span>
        <button type="button" onClick={keepEditing}>{t('继续编辑')}</button>
        <button type="button" onClick={confirmLeave}>{busyOnly ? t('仍然离开') : t('放弃修改并关闭')}</button>
      </div>
    </SurfaceDialog>
  </div>
}

/** 分区正文的装配入参：页面持有的状态加上透传的业务回调，分派函数自己不再碰 props。 */
type SectionSlot = {
  personal: SettingsPersonalProps
  machine: SettingsMachineProps
  /** 「运行端 › 查看能力」选中的引擎，作为「连接」分区的初始筛选。 */
  connectionRuntime: ProductRuntimeKind | null
  reportDirty(dirty: boolean): void
  manageAssistants(): void
  openRuntimeConnections(runtime: ProductRuntimeKind | undefined): void
  startWorkspace(value: WorkspaceSelection): void
}

/** 11 个分区 → 分区组件的一张分派表。每个 case 只做装配，不读页面其余状态。 */
function sectionBody(section: SettingsSectionId, slot: SectionSlot): ReactNode {
  switch (section) {
    case 'account': return <AccountSection {...slot.personal}/>
    case 'preferences': return <PreferencesSection {...slot.personal}/>
    case 'notifications': return <NotificationsSection {...slot.personal}/>
    case 'shortcuts': return <ShortcutsSection {...slot.personal}/>
    case 'memory': return <MemorySection {...slot.personal}/>
    case 'diagnostics': return <DiagnosticsSection {...slot.personal}/>
    case 'about': return <AboutSection {...slot.personal}/>
    case 'workspace': return <WorkspaceDirectorySection environment={slot.machine.environment} theme={slot.machine.theme} onStart={slot.startWorkspace}/>
    case 'runtime': return <RuntimeSection {...slot.machine} onConnections={slot.openRuntimeConnections} onManageAssistants={slot.manageAssistants}/>
    case 'connections': return <ConnectionsSection {...slot.machine} initialRuntime={slot.connectionRuntime} onDirtyChange={slot.reportDirty}/>
    case 'devices': return <DeviceSection {...slot.machine}/>
  }
}

/** 当前分区只记在本地：@contracts 的 `SettingsSection` 枚举还没有账户/工作目录/设备/连接
 * 这些 id，把它写进 Core 是另一个批次的事；存储被禁（隐私模式等）也不许打断切换。 */
function useRememberedSection(section: SettingsSectionId): void {
  useEffect(() => {
    writeStoredSettingsSection(typeof localStorage === 'undefined' ? null : localStorage, section)
  }, [section])
}

/** 把本页的未保存 guard 借给宿主：注册只依赖脏标记，卸载时一定归还 null，
 * 宿主才不会拿着过期的 guard 拦下已经干净的离开。 */
function useLeaveGuard(dirty: boolean, register: ((guard: SettingsLeaveGuard | null) => void) | undefined, ask: (leave: () => void, keep?: () => void) => void): void {
  useEffect(() => {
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
    return <div className="ln-settings-error" role="alert">
      <strong>{uiAttribute('{0}暂时打不开', uiAttribute(this.props.title))}</strong>
      <p>{uiAttribute('其他设置仍然可用；重试只重新加载这一区。')}</p>
      <button type="button" className="ln-action" onClick={() => { this.setState({ failed: false }); this.props.onRetry() }}>{uiAttribute('重试')}</button>
    </div>
  }
}
