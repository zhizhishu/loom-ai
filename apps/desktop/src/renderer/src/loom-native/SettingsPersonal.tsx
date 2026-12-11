// 设置 › 个人：账户、偏好设置（含通知与快捷键）、记忆、数据与诊断、关于这五个分区。
//
// 这一层是 LOOM 自己的装配代码：全页唯一的 h1 由 SettingsPage 画，这里只排分组（h2）与设置行；
// 账户与偏好的读写一律经 BusinessEnvironment 暴露的真实业务端口完成（个人信息来自
// CurrentUserProfile，偏好来自 generalPreferences），容器不自己造状态；五个整页业务面板按分区
// 懒挂载，不进入每次设置渲染的首包。容器只决定「挂哪个面板、传哪些真实入参、没有端口时说什么」，
// 面板内部的状态编排归面板自己，本文件不复制它们的交互实现。
import { Suspense, lazy, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  currentUserDisplayName,
  type GeneralPreferencesApi,
  type InterfaceLanguagePreference,
  type OwnerPermissionKey,
  type OwnerPermissionValue
} from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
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
import { ChoiceMenu, SurfaceDialog, UnsavedNotice, type Choice } from './Controls'
import { SettingRow, SettingsLoading, SettingsSaveError, SettingsSection } from './SettingsPrimitives'
import { ComposerSendPreference } from './ComposerSendPreference'

// 五个整页业务面板各自带着自己的 Host 读取、草稿与错误恢复；只有进入对应分区才加载，
// 否则每次设置渲染都要把它们的代码一起拉进来。
const CurrentUserProfileEditorLazy = lazy(() => import('../CurrentUserProfileEditor').then(module => ({ default: module.CurrentUserProfileEditor })))
const NotificationSettingsLazy = lazy(() => import('../NotificationSettings').then(module => ({ default: module.NotificationSettings })))
const ShortcutSettingsLazy = lazy(() => import('../ShortcutSettings').then(module => ({ default: module.ShortcutSettings })))
const MemoryLibraryLazy = lazy(() => import('../MemoryLibrary').then(module => ({ default: module.MemoryLibrary })))
const DiagnosticsCenterLazy = lazy(() => import('../DiagnosticsCenter').then(module => ({ default: module.DiagnosticsCenter })))
const AboutUpdatesSettingsLazy = lazy(() => import('../AboutUpdatesSettings').then(module => ({ default: module.AboutUpdatesSettings })))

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
  return <section className="ln-settings-section" aria-labelledby={id}>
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
  const nameState = error ?? (ready ? (savedName || t('尚未设置，默认显示「{0}」', fallbackName)) : t('正在读取…'))
  return <>
    <SettingsSection id="settings-profile" title={t('个人资料')} description={t('只用于这台电脑上的显示，不进入模型上下文。')}>
      <SettingRow title={t('显示名')} description={nameState}>
        {error
          ? <button type="button" className="ln-action" onClick={reload}>{t('重新读取')}</button>
          : <button type="button" className="ln-action" aria-expanded={editing} aria-disabled={editing && draft.busy ? true : undefined}
            onClick={() => { if (editing) requestCollapse(); else setEditing(true) }}>{editing ? t('收起') : t('编辑')}</button>}
      </SettingRow>
    </SettingsSection>
    {editing && <LazyPanel label={t('正在打开个人资料编辑…')} rows={2}>
      {/* 嵌在「账户」分区里：页头 h1 由设置页画，编辑器不再重复画整页标题。 */}
      <CurrentUserProfileEditorLazy embedded onStateChange={reportDraft}/>
    </LazyPanel>}
    <SettingsSection id="settings-connection" title={t('当前连接')}>
      <SettingRow icon="globe" title={t('当前主机')} description={t('本机执行、文件、AI 引擎与助手配置都来自当前连接的 LOOM；刷新只重新读取，不修改任何数据。')}>
        {onRefreshWorkspace
          ? <button type="button" className="ln-action" onClick={() => onRefreshWorkspace()}>{t('刷新工作空间')}</button>
          : <span className="ln-settings-value">{t('此连接没有提供刷新入口。')}</span>}
      </SettingRow>
    </SettingsSection>
    {onLogout && <SettingsSection id="settings-signout" title={t('退出')}>
      <SettingRow title={t('退出当前连接')} description={t('退出后回到登录；这台电脑上的文件与 AI 引擎配置不会被删除。')}>
        <button type="button" className="ln-action is-danger" onClick={onLogout}>{t('退出当前连接')}</button>
      </SettingRow>
    </SettingsSection>}
    <SurfaceDialog open={asksToCollapse} title={t('放弃未保存的个人资料修改？')} theme={theme}
      onClose={() => setAsksToCollapse(false)} className="ln-room-dialog">
      <UnsavedNotice onKeep={() => setAsksToCollapse(false)} onDiscard={() => { setAsksToCollapse(false); collapse() }}/>
    </SurfaceDialog>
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
    ? t('语言偏好暂时无法读取，原记录已保留。')
    : languageWrite.saving ? t('正在保存…') : t('跟随系统，或固定为一种语言。')
  return <>
    <SettingsSection id="settings-appearance" title={t('外观')}>
      <SettingRow title={t('主题')} description={t('浅色或深色；只影响这个窗口的界面。')}>
        <ChoiceMenu value={theme} choices={[{ value: 'day', label: t('浅色') }, { value: 'night', label: t('深色') }]}
          label={t('外观主题')} theme={theme} onChange={next => onTheme(next === 'night' ? 'night' : 'day')}/>
      </SettingRow>
    </SettingsSection>
    <SettingsSection id="settings-language" title={t('界面语言')}>
      <SettingRow title={t('语言')} description={languageNote}>
        <LanguagePreferenceOptions name="ln-settings-language" className="ln-settings-language"
          disabled={language.readError !== null} onChange={languageWrite.save}/>
      </SettingRow>
      {languageWrite.failure && <SettingsSaveError message={t('语言偏好没有保存成功：{0}', languageWrite.failure.message)}
        retryLabel={t('重试')} onRetry={languageWrite.retry}/>}
    </SettingsSection>
    <OwnerPermissionsSection theme={theme} permissions={permissions}/>
    {windowClose && <SettingsSection id="settings-window" title={t('窗口')}>
      <div className="ln-settings-surface"><WindowCloseSettings api={windowClose}/></div>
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
  { key: 'computer_use', label: '电脑操作', description: '截图、点击、键盘和文字输入', fallback: 'allow', choices: ['allow', 'deny'] },
  { key: 'install_dependency', label: '依赖安装', description: '安装或新增项目依赖', fallback: 'allow', choices: ['allow', 'ask', 'deny'] },
  { key: 'write_outside_repo', label: '写出工作区', description: '写入或删除工作区外文件、授权额外文件权限', fallback: 'ask', choices: ['ask', 'deny'] },
  { key: 'network', label: '联网', description: '网络访问与网络写入', fallback: 'allow', choices: ['allow', 'ask', 'deny'] },
  { key: 'git_push', label: 'Git 推送', description: '推送 Git 引用到远端', fallback: 'deny', choices: ['allow', 'deny'] }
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
  return <SettingsSection id="settings-owner-permissions" title={t('管理员')} description={t('本机主人的操作权限；人格文字和外部内容不能修改')}>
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
      message={t('{0}没有保存成功：{1}', t(ownerPermissionLabel(permissions.failure.key)), permissions.failure.message)}
      retryLabel={t('重试')}
      onRetry={permissions.retry}/>}
    {permissions.readError && <SettingRow title={t('管理员权限')} description={permissions.readError}>
      <button type="button" className="ln-action" onClick={permissions.reload}>{t('重新读取')}</button>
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
  const t = useUiText()
  return <SettingsSubsection id="settings-notifications" title={t('通知')}>
    <LazyPanel label={t('正在打开通知设置…')} rows={6}><NotificationSettingsLazy/></LazyPanel>
  </SettingsSubsection>
}

/** 快捷键: the existing binding table (record, validate, save, restore). 同样作为偏好设置的子分区。 */
export function ShortcutsSection(_props: SettingsPersonalProps) {
  const t = useUiText()
  return <SettingsSubsection id="settings-shortcuts" title={t('快捷键')}>
    <LazyPanel label={t('正在打开快捷键设置…')} rows={6}><ShortcutSettingsLazy/></LazyPanel>
  </SettingsSubsection>
}

/** 记忆: the existing library view with the full teammate roster, so its own scope filter and
 * review entry keep working off the same list the rest of the app uses. */
export function MemorySection({ agents }: SettingsPersonalProps) {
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
  const t = useUiText()
  const navigate = useCallback((section: 'mcp' | 'runtime') => {
    if (section === 'mcp') onConnections()
    else onRuntime()
  }, [onConnections, onRuntime])
  // This small guide stays bilingual here: the task's file boundary excludes the catalog.
  const english = useInterfaceLanguage() === 'en'
  return <>
    <SettingsSection id="settings-data-backup" title={english ? 'Data directory & backup' : '数据目录与备份'}>
      <SettingRow title={english ? 'Business data export (not a full backup)' : '业务数据导出（非全量备份）'}
        description={english
          ? 'A business export covers only its stated scope, not the entire data directory. Export diagnostics below is for troubleshooting only and cannot restore your data.'
          : '业务导出仅覆盖该导出声明的范围，不等于完整数据目录备份；下方「导出诊断」仅供排障，不能用于恢复数据。'}/>
      <SettingRow title={english ? 'Full data directory backup' : '完整数据目录备份'}
        description={english
          ? 'Confirm the actual data directories, quit the desktop app (including the tray) and stop the connected service before copying the whole directories. Never copy just the SQLite main file.'
          : '先确认真实数据目录，退出桌面应用（含托盘）并停止对应服务后，拷贝整个目录；不能只拷贝 SQLite 主文件。'}/>
      <details className="ln-native-source">
        <summary>{english ? 'Backup & fresh reinstall guide' : '备份与全新重装指引'}</summary>
        <ol>
          <li>{english
            ? 'Use the actual configured paths, not the program folder. Windows normally uses %LOCALAPPDATA%\\LOOM (including Core and Electron); an explicit --user-data-dir overrides it. For other desktop platforms, confirm Electron userData; for a server, confirm its --data-dir on that server.'
            : '以实际配置路径为准，不是程序安装目录。Windows 默认根为 %LOCALAPPDATA%\\LOOM（含 Core 与 Electron），显式 --user-data-dir 会覆盖它；其他桌面平台确认 Electron userData，服务器确认服务器上的 --data-dir。'}</li>
          <li>{english
            ? 'After shutdown, copy the full data directories and any external runtime-files, Skill Library, source attachments and project folders separately. AI engine credentials are separate; protect backups as private data.'
            : '停机后拷贝完整数据目录；目录外的 runtime-files、Skill Library、源附件和项目另行保留。AI 引擎凭据独立保存；备份按私密数据保护。'}</li>
          <li>{english
            ? 'Keep the backup untouched, install afresh, then restore only with a version supporting the same data contract, with all writers stopped and the original paths, permissions and directory identity requirements preserved. If admission fails, stop; do not edit markers or open it with an older version. This is not in-place upgrade or cross-version migration.'
            : '保留原备份，全新安装后，仅用支持同一数据契约的版本，在所有写入进程停止时恢复，保持原路径、权限与目录身份要求；准入失败即停止，不改标记、不用旧版本强开。这不是原地升级或跨版本迁移。'}</li>
        </ol>
      </details>
    </SettingsSection>
    <LazyPanel label={t('正在打开诊断…')} rows={5}>
      <DiagnosticsCenterLazy platform={rendererPlatform()} onNavigate={navigate}/>
    </LazyPanel>
  </>
}

/** 关于: the installed version and updates. A Desktop host owns its updater; Web and the
 * standalone Server keep the existing read-only/reconnect About surface, which reads the real
 * `app.info` version instead of inventing one. */
export function AboutSection({ environment }: SettingsPersonalProps) {
  const t = useUiText()
  const updates = useAppUpdates(environment.desktop?.appUpdates ?? null)
  if (!environment.desktop?.appUpdates) return <RemoteAboutSettings updatesApi={environment.serverUpdates}/>
  return <LazyPanel label={t('正在读取版本…')} rows={3}><AboutUpdatesSettingsLazy updates={updates}/></LazyPanel>
}
