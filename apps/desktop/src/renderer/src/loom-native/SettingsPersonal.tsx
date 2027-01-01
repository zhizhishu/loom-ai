// 设置 › 个人：账户、偏好设置（含通知与快捷键）、记忆、数据与诊断、关于这五个分区。
//
// 这一层是 LOOM 自己的装配代码：全页唯一的 h1 由 SettingsPage 画，这里只排分组（h2）与设置行；
// 账户与偏好的读写一律经 BusinessEnvironment 暴露的真实业务端口完成（个人信息来自
// CurrentUserProfile，偏好来自 generalPreferences），容器不自己造状态；五个整页业务面板按分区
// 懒挂载，不进入每次设置渲染的首包。容器只决定「挂哪个面板、传哪些真实入参、没有端口时说什么」，
// 面板内部的状态编排归面板自己，本文件不复制它们的交互实现。
import { Suspense, lazy, useCallback, useEffect, useRef, useState, type ComponentType, type LazyExoticComponent, type ReactNode } from 'react'
import {
  currentUserDisplayName,
  type GeneralPreferencesApi,
  type InterfaceLanguagePreference,
  type OwnerPermissionKey,
  type OwnerPermissionValue
} from '@contracts'
import * as Tabs from '@radix-ui/react-tabs'
import type { BusinessEnvironment } from '../business-environment'
import { AuthAccountSection, type AuthAccountPort } from '../../../../../web/src/AuthAccountSection'
import { MySharesSection } from './my-shares'
import { readErrorMessage } from '../error-message'
import { RENDERER_PLATFORM_ATTRIBUTE } from '../renderer-platform'
import { useCurrentUserProfile } from '../CurrentUserProfile'
import { LanguagePreferenceOptions } from '../LanguagePreferenceControl'
import { MobileLayoutProvider, useMobileViewport } from '../MobileLayout'
import { RemoteAboutSettings } from '../RemoteAboutSettings'
import { useInterfaceLanguage, useInterfaceLanguageSnapshot, useUiText } from '../interface-language'
import { useAppUpdates } from '../useAppUpdates'
import { WindowCloseSettings } from '../WindowCloseSettings'
import type { AgentProfile } from './types'
import { ChoiceMenu, UnsavedNotice, type Choice } from './Controls'
import { SettingRow, SettingSwitch, SettingsLoading, SettingsSaveError, SettingsSection } from './SettingsPrimitives'
import { useQuickAskEntries } from './quick-ask'
import { ComposerSendPreference } from './ComposerSendPreference'
import './settings-primitives.css'

// Keep the current lazy type for the lifetime of this section (including Suspense retries).
// A failed type stays rejected for the error boundary; its fresh mount gets a new type.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function retryableLazy<T extends ComponentType<any>>(load: () => Promise<{ default: T }>): () => LazyExoticComponent<T> {
  let cached: LazyExoticComponent<T> | undefined
  const create = () => lazy(() => load().catch(error => { cached = undefined; throw error }))
  return function usePanel() {
    const [Panel] = useState(() => cached ??= create())
    return Panel
  }
}

const useCurrentUserProfileEditorPanel = retryableLazy(() => import('../CurrentUserProfileEditor').then(module => ({ default: module.CurrentUserProfileEditor })))
const useNotificationSettingsPanel = retryableLazy(() => import('../NotificationSettings').then(module => ({ default: module.NotificationSettings })))
const useShortcutSettingsPanel = retryableLazy(() => import('../ShortcutSettings').then(module => ({ default: module.ShortcutSettings })))
const useMemoryLibraryPanel = retryableLazy(() => import('../MemoryLibrary').then(module => ({ default: module.MemoryLibrary })))
const useDiagnosticsCenterPanel = retryableLazy(() => import('../DiagnosticsCenter').then(module => ({ default: module.DiagnosticsCenter })))
const useAboutUpdatesSettingsPanel = retryableLazy(() => import('../AboutUpdatesSettings').then(module => ({ default: module.AboutUpdatesSettings })))

export type SettingsPersonalProps = {
  environment: BusinessEnvironment
  agents: AgentProfile[]
  theme: 'day' | 'night'
  onTheme(theme: 'day' | 'night'): void
  onLogout?(): void
  onRefreshWorkspace?(): void
  /** Jumps to 设置 › 连接 (diagnostics repairs). */
  onConnections(): void
  /** Jumps to 设置 › 运行端 (diagnostics repairs). */
  onRuntime(): void
  /** 内部 React 回调，不是 Host/RPC 字段：账户编辑器当前的草稿状态借给设置页的离开 guard，
   * 切分区或离开设置时也先问过它，未保存的个人资料草稿不会被导航静默丢掉。 */
  onAccountDraftChange?(draft: AccountDraftState): void
}

/** 账户编辑器上报给设置页的草稿状态：`dirty` = 有未保存改动，`busy` = 正在写/正在读图。 */
export type AccountDraftState = { dirty: boolean; busy: boolean }

const CLEAN_ACCOUNT_DRAFT: AccountDraftState = { dirty: false, busy: false }

type Translate = (zh: string, ...values: Array<string | number>) => string

/** The host platform the window already recorded (`renderer-platform.ts` owns the attribute);
 * only labels depend on it. */
function rendererPlatform(): NodeJS.Platform | undefined {
  if (typeof document === 'undefined') return undefined
  const recorded = document.documentElement.getAttribute(RENDERER_PLATFORM_ATTRIBUTE)
  return recorded ? (recorded as NodeJS.Platform) : undefined
}

/** 分区里挂一整块既有业务面板：只在进入该分区时加载，加载期间保留行骨架而不是空白。 */
function LazyPanel({ label, rows, children }: { label: string; rows: number; children: ReactNode }) {
  return <Suspense fallback={<SettingsLoading label={label} rows={rows}/>}>{children}</Suspense>
}

/** 偏好设置里的子分区：嵌进来的整块面板自带卡片，所以这里只重复 `SettingsSection` 的 h2 标题
 *  与 4px 的标题/内容间距，不再套一层行卡片（两层卡片会互相描边）。 */
function SettingsSubsection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return <section className="ln-settings-section ln-settings-subsection" aria-labelledby={id}>
    <header className="ln-settings-section-head">
      <div className="ln-settings-section-copy"><h2 id={id} className="ln-settings-section-title">{title}</h2></div>
    </header>
    {children}
  </section>
}

/** Host 调用也可能同步抛出（端口缺失、桥接被裁剪）：统一转成 rejection，让「读不到」与
 * 「没保存成功」都落到各自的失败分支，而不是让整个分区直接崩掉。 */
function hostCall<T>(call: () => Promise<T>): Promise<T> {
  try { return Promise.resolve(call()) } catch (error) { return Promise.reject(error) }
}

/** Radix owns focus and arrow keys. Switching away from the editor uses the page's draft guard. */
export function AccountTabs({ personal, port, onSwitch }: {
  personal: SettingsPersonalProps
  port: AuthAccountPort
  onSwitch(leave: () => void): void
}) {
  const t = useUiText()
  const [tab, setTab] = useState('profile')
  const shares = personal.environment.shares
  const active = tab === 'shares' && !shares ? 'profile' : tab
  return <Tabs.Root className="ln-account-tabs" value={active} activationMode="manual"
    onValueChange={next => onSwitch(() => setTab(next))}>
    <Tabs.List className="ln-segment-tabs" aria-label={t('账户')}>
      <Tabs.Trigger value="profile">{t('个人资料')}</Tabs.Trigger>
      <Tabs.Trigger value="security">{t('账号与安全')}</Tabs.Trigger>
      <Tabs.Trigger value="devices">{t('登录设备')}</Tabs.Trigger>
      {shares && <Tabs.Trigger value="shares">{t('我的分享')}</Tabs.Trigger>}
    </Tabs.List>
    <Tabs.Content value="profile"><AccountSection {...personal}/></Tabs.Content>
    <Tabs.Content value="security"><AuthAccountSection port={port} view="security"/></Tabs.Content>
    <Tabs.Content value="devices"><AuthAccountSection port={port} view="devices" theme={personal.theme}/></Tabs.Content>
    {shares && <Tabs.Content value="shares"><MySharesSection port={shares}/></Tabs.Content>}
  </Tabs.Root>
}

/**
 * 账户: the local profile this window already shows, the connection it belongs to, and signing out.
 *
 * 资料编辑是既有的编辑器；这里只负责它的挂载与「收起」这一条路径：编辑器保存中不收起
 * （卸载会丢掉正在写的这次保存，按钮保持可聚焦、只拒绝这一次点击），有未保存草稿时先问一句
 * 再收起，所以收起不会静默丢掉草稿。同一份草稿状态也上报给设置页的离开 guard：切到别的设置
 * 或离开设置页时，未保存草稿与在飞的保存一样要先问过用户。读取失败只说读失败，不拿默认显示名
 * 冒充已保存的值。
 */
export function AccountSection({ theme, onLogout, onRefreshWorkspace, onAccountDraftChange }: SettingsPersonalProps) {
  const CurrentUserProfileEditorLazy = useCurrentUserProfileEditorPanel()
  const t = useUiText()
  const { profile, ready, error, reload } = useCurrentUserProfile()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<AccountDraftState>(CLEAN_ACCOUNT_DRAFT)
  const [asksToCollapse, setAsksToCollapse] = useState(false)
  // 编辑器每次上报的草稿状态：收起按钮据此决定「拒绝 / 先问 / 直接收起」，设置页的离开 guard
  // 与它拿的是同一份事实。
  const reportDraft = useCallback((dirty: boolean, busy: boolean) => {
    setDraft({ dirty, busy })
    onAccountDraftChange?.({ dirty, busy })
  }, [onAccountDraftChange])
  const collapse = useCallback(() => {
    setDraft(CLEAN_ACCOUNT_DRAFT)
    onAccountDraftChange?.(CLEAN_ACCOUNT_DRAFT)
    setEditing(false)
  }, [onAccountDraftChange])
  // 卸载（切分区、分区错误边界重挂、离开设置）时归还干净状态：离开 guard 不会拿着上一份脏事实
  // 拦住已经干净的导航。
  useEffect(() => () => { onAccountDraftChange?.(CLEAN_ACCOUNT_DRAFT) }, [onAccountDraftChange])
  const requestCollapse = useCallback(() => {
    if (draft.busy) return
    if (draft.dirty) { setAsksToCollapse(true); return }
    collapse()
  }, [collapse, draft.busy, draft.dirty])
  const savedName = profile.displayName.trim()
  const fallbackName = currentUserDisplayName(profile)
  const nameState = error ?? (ready ? (savedName || t('默认显示「{0}」', fallbackName)) : t('正在读取…'))
  return <>
    <SettingsSection id="settings-profile" title={t('个人资料')} description={t('个人资料只在本机显示，不会发给 AI')}>
      <SettingRow title={t('显示名')} description={nameState}>
        {error
          ? <button type="button" className="ln-action" onClick={reload}>{t('重试')}</button>
          : <button type="button" className="ln-action" aria-expanded={editing} aria-disabled={editing && draft.busy ? true : undefined}
            onClick={() => { if (editing) requestCollapse(); else setEditing(true) }}>{editing ? t('收起') : t('编辑')}</button>}
      </SettingRow>
    </SettingsSection>
    {editing && <LazyPanel label={t('正在打开个人资料…')} rows={2}>
      {/* 嵌在「账户」分区里：页头 h1 由设置页画，编辑器不再重复画整页标题。 */}
      <CurrentUserProfileEditorLazy embedded onStateChange={reportDraft}/>
    </LazyPanel>}
    <SettingsSection id="settings-connection" title={t('当前连接')}>
      <SettingRow icon="globe" title={t('当前工作空间')} description={t('本机任务、文件、AI 引擎和助手设置来自当前连接的 LOOM。刷新不会改动数据。')}>
        {onRefreshWorkspace
          ? <button type="button" className="ln-action" onClick={() => onRefreshWorkspace()}>{t('刷新工作空间')}</button>
          : <span className="ln-settings-value">{t('当前连接不支持刷新')}</span>}
      </SettingRow>
    </SettingsSection>
    {onLogout && <SettingsSection id="settings-signout" title={t('退出')}>
      <SettingRow title={t('退出当前连接')} description={t('退出后会回到登录页，电脑上的文件和 AI 引擎设置都会保留')}>
        <button type="button" className="ln-action is-danger" onClick={onLogout}>{t('退出当前连接')}</button>
      </SettingRow>
    </SettingsSection>}
    <UnsavedNotice open={asksToCollapse} theme={theme} title={t('放弃对个人资料的修改？')}
      onKeep={() => setAsksToCollapse(false)} onDiscard={() => { setAsksToCollapse(false); collapse() }}/>
  </>
}

/**
 * 偏好设置: appearance, interface language, this machine owner's administrator permissions,
 * the window's close behavior where the platform has one, the composer's Enter behavior,
 * and the notification and shortcut blocks merged in from their retired sections.
 *
 * 主题与语言都是「选中即生效」：主题由宿主直接应用，语言由 `interface-language` 的本地快照
 * 统一发布，本文件不改这两条通道，只补界面必须如实说明的部分——语言写入失败时快照停在原值、
 * 行里保留失败的这一次选择并给出重试。管理员权限是逐个键的 Host 写入，见下方 port。
 */
export function PreferencesSection(props: SettingsPersonalProps) {
  const { environment, theme, onTheme } = props
  const t = useUiText()
  const generalPreferences = environment.preferences.generalPreferences
  const language = useInterfaceLanguageSnapshot()
  const languageWrite = useLanguagePreferenceWrite(generalPreferences)
  const permissions = useOwnerPermissions(generalPreferences)
  const windowClose = environment.desktop?.windowClose
  const languageNote = language.readError
    ? t('无法加载语言设置，原设置已保留')
    : languageWrite.saving ? t('正在保存…') : t('跟随系统或选择一种语言')
  return <>
    <SettingsSection id="settings-appearance" title={t('外观')}>
      <SettingRow title={t('主题')} description={t('只对当前窗口生效')}>
        <ChoiceMenu value={theme} choices={[{ value: 'day', label: t('浅色') }, { value: 'night', label: t('深色') }]}
          label={t('外观主题')} theme={theme} onChange={next => onTheme(next === 'night' ? 'night' : 'day')}/>
      </SettingRow>
    </SettingsSection>
    <SettingsSection id="settings-language" title={t('界面语言')}>
      <SettingRow title={t('语言')} description={languageNote}>
        <LanguagePreferenceOptions name="ln-settings-language" className="ln-settings-language"
          disabled={language.readError !== null} onChange={languageWrite.save}/>
      </SettingRow>
      {languageWrite.failure && <SettingsSaveError message={t('未能保存语言设置：{0}', languageWrite.failure.message)}
        retryLabel={t('重试')} onRetry={languageWrite.retry}/>}
    </SettingsSection>
    <OwnerPermissionsSection theme={theme} permissions={permissions}/>
    {windowClose && <SettingsSection id="settings-window" title={t('窗口')}>
      <WindowCloseSettings api={windowClose}/>
    </SettingsSection>}
    <ComposerSendPreference/>
    {/* 通知与快捷键并进偏好设置：各自带一条子分区标题，全页仍然只有 SettingsPage 画的那一个 h1。 */}
    <NotificationsSection {...props}/>
    <ShortcutsSection {...props}/>
  </>
}

/** 管理员权限的一行：可选取值与「未设置时 Core 采用的值」都来自 Core 自己，不是本界面的猜测
 * （`crates/loom-core/src/creation_preferences.rs` 的 `valid_owner_permission`，
 * `crates/loom-core/src/action.rs` 的 `owner_permission_decision`）。 */
type OwnerPermissionRow = {
  key: OwnerPermissionKey
  label: string
  description: string
  /** 未设置时 Core 实际采用的值。 */
  fallback: OwnerPermissionValue
  choices: readonly OwnerPermissionValue[]
}

const OWNER_PERMISSION_ROWS: readonly OwnerPermissionRow[] = [
  { key: 'computer_use', label: '电脑操作', description: '截屏、点击、按键和输入文字', fallback: 'allow', choices: ['allow', 'deny'] },
  { key: 'install_dependency', label: '依赖安装', description: '为项目添加或安装依赖', fallback: 'allow', choices: ['allow', 'ask', 'deny'] },
  { key: 'write_outside_repo', label: '写出工作区', description: '在工作区外写入或删除文件，或授予额外的文件权限', fallback: 'ask', choices: ['ask', 'deny'] },
  { key: 'network', label: '联网', description: '访问网络或向外发送数据', fallback: 'allow', choices: ['allow', 'ask', 'deny'] },
  { key: 'git_push', label: 'Git 推送', description: '将分支或标签等推送到远程仓库', fallback: 'deny', choices: ['allow', 'deny'] }
]

const OWNER_PERMISSION_LABELS: Record<OwnerPermissionValue, string> = { allow: '允许', ask: '询问', deny: '拒绝' }

/** 管理员权限的 Host 端口：一次读取、逐键写入。界面上的值始终是 Host 确认过的值；
 * 写入期间只拒绝重复提交、不夺走焦点；写入失败时值没有变，失败的那一对键值留给「重试」。 */
type OwnerPermissionStore = {
  confirmed: Partial<Record<OwnerPermissionKey, OwnerPermissionValue>>
  status: 'reading' | 'ready' | 'unreadable'
  readError: string | null
  pendingKey: OwnerPermissionKey | null
  failure: { key: OwnerPermissionKey; value: OwnerPermissionValue; message: string } | null
  reload(): void
  write(key: OwnerPermissionKey, value: OwnerPermissionValue): void
  /** 重试失败的那一次写入（同一对键值），不另造一次新改动。 */
  retry(): void
}

const NOTHING_CONFIRMED: Partial<Record<OwnerPermissionKey, OwnerPermissionValue>> = {}

function useOwnerPermissions(api: GeneralPreferencesApi): OwnerPermissionStore {
  const [confirmed, setConfirmed] = useState(NOTHING_CONFIRMED)
  const [status, setStatus] = useState<OwnerPermissionStore['status']>('reading')
  const [readError, setReadError] = useState<string | null>(null)
  const [pendingKey, setPendingKey] = useState<OwnerPermissionKey | null>(null)
  const [failure, setFailure] = useState<OwnerPermissionStore['failure']>(null)
  // 卸载后到达的读取与写入结果一律丢弃，权限取值只属于当前这次挂载；两个代次分开记，
  // 一次重新读取不会把正在写的那一行的「保存中」卡住。
  const mounted = useRef(true)
  const readTicket = useRef(0)
  const writeTicket = useRef(0)
  const writing = useRef(false)
  // StrictMode 会 setup → cleanup → setup 跑两遍：setup 里显式置回 true，只有真正的卸载才把结果
  // 丢掉；否则第二次 setup 之后 mounted 恒为 false，读到的权限值全被当成卸载后到达的结果丢弃。
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const read = useCallback(() => {
    const ticket = ++readTicket.current
    setStatus(current => current === 'ready' ? current : 'reading')
    setReadError(null)
    void hostCall(() => api.get()).then(snapshot => {
      if (!mounted.current || ticket !== readTicket.current) return
      setConfirmed(snapshot.ownerPermissions ?? NOTHING_CONFIRMED)
      setStatus('ready')
    }).catch(error => {
      if (!mounted.current || ticket !== readTicket.current) return
      // 已经读到过的取值继续显示（那是 Host 的真实状态）；一次都没读到才说读不到。
      setStatus(current => current === 'ready' ? 'ready' : 'unreadable')
      setReadError(readErrorMessage(error))
    })
  }, [api])
  useEffect(() => { read() }, [read])
  const write = useCallback((key: OwnerPermissionKey, value: OwnerPermissionValue) => {
    if (writing.current) return
    writing.current = true
    const ticket = ++writeTicket.current
    setPendingKey(key)
    setFailure(null)
    void hostCall(() => api.setOwnerPermission(key, value)).then(snapshot => {
      if (!mounted.current || ticket !== writeTicket.current) return
      setConfirmed(snapshot.ownerPermissions ?? NOTHING_CONFIRMED)
      setStatus('ready')
      setReadError(null)
    }).catch(error => {
      if (!mounted.current || ticket !== writeTicket.current) return
      setFailure({ key, value, message: readErrorMessage(error) })
    }).finally(() => {
      writing.current = false
      if (!mounted.current || ticket !== writeTicket.current) return
      setPendingKey(null)
    })
  }, [api])
  const retry = useCallback(() => {
    const attempt = failure
    if (attempt) write(attempt.key, attempt.value)
  }, [failure, write])
  return { confirmed, status, readError, pendingKey, failure, reload: read, write, retry }
}

/** 一组可选权限值。Host 上已经存在、但不在本组取值里的值原样列成一个不可选条目，
 * 免得把一个本界面不认识的取值画成「允许 / 询问 / 拒绝」里的某一个。 */
function ownerPermissionChoices(t: Translate, row: OwnerPermissionRow, confirmed: OwnerPermissionValue | undefined, locked: boolean): Choice[] {
  const choices: Choice[] = row.choices.map(value => ({ value, label: t(OWNER_PERMISSION_LABELS[value]), disabled: locked }))
  if (confirmed !== undefined && !row.choices.includes(confirmed)) choices.push({ value: confirmed, label: confirmed, disabled: true })
  return choices
}

function OwnerPermissionsSection({ theme, permissions }: { theme: 'day' | 'night'; permissions: OwnerPermissionStore }) {
  const t = useUiText()
  const readable = permissions.status === 'ready'
  return <SettingsSection id="settings-owner-permissions" title={t('管理员')} description={t('这些权限由本机管理员决定，助手设定和外部内容都不能更改')}>
    {OWNER_PERMISSION_ROWS.map(row => {
      const confirmed = permissions.confirmed[row.key]
      const busy = permissions.pendingKey === row.key
      return <SettingRow key={row.key} title={t(row.label)} description={t(row.description)}>
        {readable || confirmed !== undefined
          ? <ChoiceMenu value={confirmed ?? row.fallback}
            choices={ownerPermissionChoices(t, row, confirmed, permissions.pendingKey !== null)}
            label={t(row.label)} theme={theme}
            onChange={next => permissions.write(row.key, next as OwnerPermissionValue)}/>
          : <span className="ln-settings-value">{permissions.status === 'reading' ? t('正在读取…') : t('暂时无法读取')}</span>}
        {busy && <span className="ln-settings-value">{t('保存中…')}</span>}
      </SettingRow>
    })}
    {permissions.failure && <SettingsSaveError
      message={t('未能保存「{0}」：{1}', t(ownerPermissionLabel(permissions.failure.key)), permissions.failure.message)}
      retryLabel={t('重试')}
      onRetry={permissions.retry}/>}
    {permissions.readError && <SettingRow title={t('管理员权限')} description={permissions.readError}>
      <button type="button" className="ln-action" onClick={permissions.reload}>{t('重试')}</button>
    </SettingRow>}
  </SettingsSection>
}

function ownerPermissionLabel(key: OwnerPermissionKey): string {
  return OWNER_PERMISSION_ROWS.find(row => row.key === key)?.label ?? key
}

/** 语言偏好仍然是「选中即写」：这里只补两件界面必须如实说明的事——同一次选择在写入完成前
 * 重复提交只算一次；写入失败时把那次选择留给「重试」，本地语言快照停在原值，不假装已切换。 */
type LanguageWriteStore = {
  saving: boolean
  failure: { preference: InterfaceLanguagePreference; message: string } | null
  save(preference: InterfaceLanguagePreference): void
  retry(): void
}

function useLanguagePreferenceWrite(api: GeneralPreferencesApi): LanguageWriteStore {
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<LanguageWriteStore['failure']>(null)
  const mounted = useRef(true)
  const ticket = useRef(0)
  const pending = useRef<InterfaceLanguagePreference | null>(null)
  // 同 `useOwnerPermissions`：setup 显式置回 true，卸载才关闭这次挂载的写入结果。
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const save = useCallback((preference: InterfaceLanguagePreference) => {
    if (pending.current === preference) return
    pending.current = preference
    const request = ++ticket.current
    setSaving(true)
    setFailure(null)
    void hostCall(() => api.setInterfaceLanguagePreference(preference)).then(() => {
      if (!mounted.current || request !== ticket.current) return
      setFailure(null)
    }).catch(error => {
      if (!mounted.current || request !== ticket.current) return
      setFailure({ preference, message: readErrorMessage(error) })
    }).finally(() => {
      if (!mounted.current || request !== ticket.current) return
      pending.current = null
      setSaving(false)
    })
  }, [api])
  const retry = useCallback(() => {
    const target = failure?.preference
    if (target) save(target)
  }, [failure, save])
  return { saving, failure, save, retry }
}

/** 通知: the existing notification preference surface — in-app switches only, no push timing
 * and no external channel in this build. Its own read/save/rollback states stay inside it.
 * 现在作为偏好设置的子分区；标题由本函数自己画，不另起页头。 */
export function NotificationsSection(_props: SettingsPersonalProps) {
  const NotificationSettingsLazy = useNotificationSettingsPanel()
  const t = useUiText()
  return <SettingsSubsection id="settings-notifications" title={t('通知')}>
    <LazyPanel label={t('正在打开通知设置…')} rows={6}><NotificationSettingsLazy/></LazyPanel>
  </SettingsSubsection>
}

/** 快捷键: the existing binding table (record, validate, save, restore). 同样作为偏好设置的子分区。 */
export function ShortcutsSection({ environment }: SettingsPersonalProps) {
  const ShortcutSettingsLazy = useShortcutSettingsPanel()
  const t = useUiText()
  const desktop = environment.desktop
  return <SettingsSubsection id="settings-shortcuts" title={t('快捷键')}>
    {(desktop?.quickAskShortcut || desktop?.quickAskFloat) && <QuickAskSettings desktop={desktop}/>}
    <LazyPanel label={t('正在打开快捷键设置…')} rows={6}><ShortcutSettingsLazy/></LazyPanel>
  </SettingsSubsection>
}

function QuickAskSettings({ desktop }: { desktop: NonNullable<BusinessEnvironment['desktop']> }) {
  const t = useUiText()
  const { shortcut, floating } = useQuickAskEntries(desktop)
  const control = (entry: typeof shortcut, label: string, description: string, refusal: string | null) =>
    <SettingRow title={label} description={description} details={refusal && <span role="alert">{refusal}</span>}>
      {entry.readFailed ? <button type="button" className="ln-action" onClick={entry.refresh}>{t('重试')}</button>
        : entry.supported === null ? <span className="ln-settings-value">{t('正在读取…')}</span>
          : !entry.supported ? <span className="ln-settings-value">{t('当前平台不支持')}</span>
            : <SettingSwitch label={label} checked={entry.enabled} busy={entry.busy} onChange={entry.onSetEnabled}/>}
    </SettingRow>
  return <SettingsSection id="settings-quick-ask" title={t('快问')}>
    <SettingRow title={t('应用内快问快捷键')}><kbd>Ctrl/Cmd+Shift+K</kbd></SettingRow>
    {desktop.quickAskShortcut && control(shortcut, t('全局快问快捷键'), 'Ctrl/Cmd+Alt+Shift+J',
      shortcut.refusal === 'conflict' ? t('该快捷键已被占用，应用内 Ctrl/Cmd+Shift+K 仍可使用。')
        : shortcut.refusal ? t('系统拒绝注册，应用内 Ctrl/Cmd+Shift+K 仍可使用。') : null)}
    {desktop.quickAskFloat && control(floating, t('快问悬浮入口'),
      floating.enabled ? t('悬浮入口已开启，点击悬浮入口可唤起快问。') : t('默认关闭；开启后显示桌面悬浮入口，点击可唤起快问。'),
      floating.refusal ? t('悬浮入口设置未生效，请重试。') : null)}
  </SettingsSection>
}

/** 记忆: the existing library view with the full teammate roster, so its own scope filter and
 * review entry keep working off the same list the rest of the app uses. */
export function MemorySection({ agents }: SettingsPersonalProps) {
  const MemoryLibraryLazy = useMemoryLibraryPanel()
  const t = useUiText()
  const mobile = useMobileViewport(true)
  // The native entry has no legacy App provider; keep list/detail navigation responsive here.
  return <MobileLayoutProvider value={mobile}>
    <LazyPanel label={t('正在打开记忆…')} rows={5}><MemoryLibraryLazy agents={agents}/></LazyPanel>
  </MobileLayoutProvider>
}

/** 数据与诊断: checks, repairs and the diagnostics export. A repair jumps to the section that
 * owns it, so the row's next step is a real navigation instead of a dead button. */
export function DiagnosticsSection({ onConnections, onRuntime }: SettingsPersonalProps) {
  const DiagnosticsCenterLazy = useDiagnosticsCenterPanel()
  const t = useUiText()
  const navigate = useCallback((section: 'mcp' | 'runtime') => {
    if (section === 'mcp') onConnections()
    else onRuntime()
  }, [onConnections, onRuntime])
  const english = useInterfaceLanguage() === 'en'
  return <>
    <LazyPanel label={t('正在打开诊断…')} rows={5}>
      <DiagnosticsCenterLazy platform={rendererPlatform()} onNavigate={navigate}/>
    </LazyPanel>
    <details id="settings-data-backup" className="ln-native-source">
      <summary>{english ? 'Manual backup and reinstall' : '手动备份与重装说明'}</summary>
      <ol>
        <li>{english
          ? 'An export includes only the selected data. A diagnostics package cannot restore your data.'
          : '业务导出只包含所选内容，诊断包不能用来恢复数据。'}</li>
        <li>{english
          ? 'Quit the app and stop the service before copying the full data directory. Save external projects and attachments separately.'
          : '退出应用并停止服务后，复制整个数据目录，另存目录外的项目和附件。'}</li>
        <li>{english
          ? 'After reinstalling a compatible version, stop the service and restore the backup with its original paths and permissions.'
          : '重装兼容版本后，先停止服务，再按原路径和权限恢复备份。'}</li>
      </ol>
    </details>
  </>
}

/** 关于: the installed version and updates. A Desktop host owns its updater; Web and the
 * standalone Server keep the existing read-only/reconnect About surface, which reads the real
 * `app.info` version instead of inventing one. */
export function AboutSection({ environment }: SettingsPersonalProps) {
  const AboutUpdatesSettingsLazy = useAboutUpdatesSettingsPanel()
  const t = useUiText()
  const updates = useAppUpdates(environment.desktop?.appUpdates ?? null)
  if (!environment.desktop?.appUpdates) return <RemoteAboutSettings updatesApi={environment.serverUpdates}/>
  return <LazyPanel label={t('正在读取版本…')} rows={3}><AboutUpdatesSettingsLazy updates={updates}/></LazyPanel>
}
