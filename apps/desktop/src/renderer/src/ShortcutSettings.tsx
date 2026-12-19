/**
 * 快捷键设置（LOOM 自有实现）。
 *
 * 一行一个动作：动作名在左，键帽（同时是录制入口）在右；键盘组合与鼠标侧键是两种绑定，各自
 * 带一个清除入口。录制在对话框里进行，冲突、平台限制与校验结果就地说明，保存仍然走 Host 的
 * 偏好接口（一次写整份偏好），所以这里不会出现“只改了界面”的假保存。
 *
 * 状态组织：`editing` 是“正在录制的那一行”——候选键、它的校验结果和“这次是恢复默认”的意图
 * 一起变，就放在同一个对象里；`busy`/`saveError`/`focusRequest` 只描述保存这一次提交；
 * `toast` 只说刚刚保存成功。分区、行、对话框中继全部来自 loom-native 的原语。
 */

import { useTaskCapability } from './TaskCapabilityProvider'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import type { ShortcutActionId, ShortcutMouseSide, ShortcutPreferences } from '@contracts'
import { SHORTCUTS, shortcutAvailable, SHORTCUT_MOUSE_SIDES, normalizeShortcut, shortcutDefaults, shortcutKeyParts, validateShortcut, type ShortcutKeyEvent } from '../../shared/shortcuts'
import { FormMessage, SurfaceDialog } from './loom-native/Controls'
import { composerPrimaryEnterLabel, useComposerSendPreference } from './loom-native/ComposerSendPreference'
import { Icon } from './loom-native/icons'
import { SettingRow, SettingsLoading, SettingsSection } from './loom-native/SettingsPrimitives'
import { useShortcuts } from './ShortcutProvider'
import { resolvedThemeFromDocument } from './theme'
import { UiText, uiAttribute, useUiText } from './interface-language'
import './shortcut-settings.css'

type Shortcuts = NonNullable<ReturnType<typeof useShortcuts>>
type Command = typeof SHORTCUTS[number]
/** 一次录制得到的候选键：键盘组合或鼠标侧键。 */
export type ShortcutCandidate = { kind: 'keyboard'; binding: string } | { kind: 'mouse'; side: ShortcutMouseSide }
type Candidate = ShortcutCandidate
type SaveOwner = ShortcutActionId | 'send' | 'reset'

/** Host 与界面共用的按键事实：只看这次按键，不读对话框状态。 */
export type ShortcutRecorderKey = ShortcutKeyEvent & { keyCode?: number }
/**
 * 录制框对一次按键的唯一判定。`skip` 不拦截浏览器默认行为（组合中、连发、Tab 让焦点走），
 * `ignored` 已经拦截，但不产生候选（只按修饰键）：两者都和界面当前行为一致。
 */
export type ShortcutRecorderAction =
  | { kind: 'skip' }
  | { kind: 'cancel' }
  | { kind: 'commit' }
  | { kind: 'ignored' }
  | { kind: 'candidate'; candidate: ShortcutCandidate; error: string | null }

/**
 * 按键 → 录制动作。真实录制（normalize 平台修饰键）与不可保存的原因（validate）都在这里，
 * 组件只负责把结果写回 `editing`；测试不必模拟 DOM 也能确认这两条语义。
 */
export function shortcutRecorderAction(
  event: ShortcutRecorderKey,
  platform: NodeJS.Platform,
  busy = false
): ShortcutRecorderAction {
  if (busy || event.isComposing || event.keyCode === 229 || event.repeat) return { kind: 'skip' }
  if (event.key === 'Escape') return { kind: 'cancel' }
  // Tab 仍然属于对话框的焦点顺序，不是可录制的键。
  if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) return { kind: 'skip' }
  if (event.key === 'Enter' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) return { kind: 'commit' }
  const binding = normalizeShortcut(event, platform)
  if (!binding) return { kind: 'ignored' }
  return { kind: 'candidate', candidate: { kind: 'keyboard', binding }, error: validateShortcut(binding, platform) }
}

/** 候选键要写入的下一份偏好：键盘组合是独占的，侧键只换自己被按下的那一个。 */
export function shortcutPreferencesWithCandidate(
  preferences: ShortcutPreferences,
  actionId: ShortcutActionId,
  candidate: ShortcutCandidate,
  restoreIntent = false
): ShortcutPreferences {
  const next = structuredClone(preferences)
  if (candidate.kind === 'mouse') {
    next.mouse[candidate.side] = actionId
    return next
  }
  next.bindings[actionId] = candidate.binding
  // 同一个组合只能属于一个动作：换过来，旧动作留空，而不是让两条都指向同一个键。
  for (const row of SHORTCUTS) {
    if (row.id !== actionId && next.bindings[row.id] === candidate.binding) next.bindings[row.id] = null
  }
  if (restoreIntent) {
    for (const side of SHORTCUT_MOUSE_SIDES) if (next.mouse[side] === actionId) next.mouse[side] = null
  }
  return next
}

/** 正在录制的候选是否与当前偏好里的另一条操作冲突（任务能力被收走时不参与）。 */
export function shortcutConflictRow(
  preferences: ShortcutPreferences,
  actionId: ShortcutActionId,
  candidate: ShortcutCandidate,
  tasksEnabled: boolean
): Command | null {
  return SHORTCUTS.find(row => shortcutAvailable(row.id, tasksEnabled) && row.id !== actionId
    && (candidate.kind === 'keyboard'
      ? preferences.bindings[row.id] === candidate.binding
      : preferences.mouse[candidate.side] === row.id)) ?? null
}

/** 保存后把焦点还到哪个锚点；恢复默认不抢焦点。 */
export function shortcutFocusSelector(owner: ShortcutActionId | 'send' | 'reset'): string | null {
  return owner === 'send' ? '#shortcut-send-mode' : owner === 'reset' ? null : `[data-edit="${owner}"]`
}

/** 「恢复所有默认设置」唯一的事实来源：整份偏好回到默认，侧键与发送方式一起复位。 */
export function shortcutResetPreferences(): ShortcutPreferences {
  return shortcutDefaults()
}

/** 正在录制的那一行：候选键、校验结果与恢复默认的意图总是一起变。 */
interface Recorder {
  row: Command
  candidate: Candidate | null
  /** 平台限制/保留组合等校验结果；有值时不能保存。 */
  error: string | null
  /** 这次录制是为了把这件操作换回默认键（会同时清掉它的侧键绑定）。 */
  restoreIntent: boolean
}

const defaults = shortcutDefaults()

/** 两个 Portal 对话框没有主题 prop（这一页不是顶层表面），需要一个自己的主题。 */
function currentTheme(): 'day' | 'night' {
  return typeof document === 'undefined' ? 'day' : resolvedThemeFromDocument(document.documentElement)
}

/** Browser shortcuts still work without the editable desktop bindings. */
function ShortcutUnavailable(): React.JSX.Element {
  const t = useUiText()
  const { sendMode, platform } = useComposerSendPreference()
  const primary = platform === 'darwin' ? '⌘' : 'Ctrl'
  const keys = (label: string) => <span className="shortcut-keycaps"><kbd>{label}</kbd></span>
  return <section className="ln-shortcut-settings">
    <SettingsSection id="shortcut-unavailable" title={t('网页端快捷键一览')}
      description={t('此环境暂无快捷键配置。以下按键可以直接使用。')}>
      <SettingRow title={t('搜索工作空间')}>{keys(`${primary} + K`)}</SettingRow>
      <SettingRow title={t('收起或展开侧栏')}>{keys(`${primary} + B`)}</SettingRow>
      <SettingRow title={t('打开设置')}>{keys(`${primary} + ,`)}</SettingRow>
      <SettingRow title={t('发送消息')}>{keys(sendMode === 'enter' ? 'Enter' : composerPrimaryEnterLabel(platform))}</SettingRow>
      <SettingRow title={t('换行')}>{keys(sendMode === 'enter' ? 'Shift + Enter' : 'Enter')}</SettingRow>
    </SettingsSection>
  </section>
}

/** 录制中的一次局部更新：候选键、校验结果与意图一起写回，调用方不必各自拼对象。 */
function withCandidate(current: Recorder, candidate: Candidate | null, error: string | null, restoreIntent = false): Recorder {
  return { ...current, candidate, error, restoreIntent }
}

function sideLabel(t: (chinese: string, ...values: Array<string | number>) => string, side: ShortcutMouseSide): string {
  return t(side === 'side1' ? '侧键 1' : '侧键 2')
}

/** 键帽：一个组合拆成几个 `<kbd>`，未绑定就说未绑定。 */
function ShortcutKeycaps({ binding, platform }: { binding: string | null; platform: NodeJS.Platform }): React.JSX.Element {
  const t = useUiText()
  return binding
    ? <span className="shortcut-keycaps">{shortcutKeyParts(binding, platform).map((key, index) => <kbd key={index}>{t(key)}</kbd>)}</span>
    : <span className="shortcut-unbound">{t('未绑定')}</span>
}

/**
 * 一行的右端：录入口、清除、已分配的侧键与“恢复默认”。
 *
 * 每个按钮都自带可访问名（含动作名与键位），所以读屏不必靠可见键帽去猜这一行是什么；
 * `data-edit` 是保存成功后把焦点还回来的锚点。
 */
function ShortcutBindingControls({ row, binding, sides, busy, platform, onEdit, onClearBinding, onClearSide, onRestore }: {
  row: Command
  binding: string | null
  sides: readonly ShortcutMouseSide[]
  busy: boolean
  platform: NodeJS.Platform
  onEdit(row: Command): void
  onClearBinding(row: Command): void
  onClearSide(row: Command, side: ShortcutMouseSide): void
  onRestore(row: Command): void
}): React.JSX.Element {
  const t = useUiText()
  const pressed = binding ? shortcutKeyParts(binding, platform).map(key => t(key)).join(' ') : t('键盘未绑定')
  return <div className="shortcut-bindings" data-command={row.id}>
    <button type="button" className="ln-action shortcut-binding" data-edit={row.id} disabled={busy}
      title={t('点击录制键盘或鼠标侧键')}
      aria-label={t('修改{0}绑定，{1}', t(row.name), pressed)}
      onClick={() => onEdit(row)}><ShortcutKeycaps binding={binding} platform={platform}/></button>
    {binding !== null && <button type="button" className="shortcut-clear" disabled={busy}
      aria-label={t('清除{0}键盘快捷键', t(row.name))} title={t('清除键盘快捷键')}
      onClick={() => onClearBinding(row)}><Icon name="close" size={13}/></button>}
    {sides.map(side => <span className="shortcut-mouse-control" key={side}>
      <button type="button" className="ln-action shortcut-binding shortcut-mouse-binding" disabled={busy}
        aria-label={t('修改{0}的{1}', t(row.name), sideLabel(t, side))}
        onClick={() => onEdit(row)}><span className="shortcut-mouse-key">{sideLabel(t, side)}</span></button>
      <button type="button" className="shortcut-clear" disabled={busy}
        aria-label={t('清除{0}的{1}', t(row.name), sideLabel(t, side))} title={t('清除这个侧键绑定')}
        onClick={() => onClearSide(row, side)}><Icon name="close" size={13}/></button>
    </span>)}
    {(binding !== row.binding || sides.length > 0) && <button type="button" className="ln-action shortcut-restore" disabled={busy}
      aria-label={t('恢复{0}默认绑定', t(row.name))} title={t('恢复默认键盘快捷键，并清除本项的侧键绑定')}
      onClick={() => onRestore(row)}>{t('恢复默认')}</button>}
  </div>
}

/**
 * 录制对话框的内容：一个接收按键的框、一行就地结果、取消/保存。
 *
 * `recorder` 是普通 prop 而不是 `ref`：它只是把按键捕获区交回给调用方去聚焦，
 * 组件本身不保存任何录制状态。
 */
export function ShortcutRecorderContent({
  recorder, name, candidate, platform, invalid, failure, note, busy, saveLabel, canSave, onKeyDown, onCancel, onSave
}: {
  recorder: RefObject<HTMLDivElement | null>
  name: string
  candidate: Candidate | null
  platform: NodeJS.Platform
  invalid: boolean
  failure: ReactNode
  note: ReactNode
  busy: boolean
  saveLabel: string
  canSave: boolean
  onKeyDown(event: KeyboardEvent<HTMLDivElement>): void
  onCancel(): void
  onSave(): void
}): React.JSX.Element {
  const t = useUiText()
  return <div className="ln-room-content shortcut-editor">
    <div ref={recorder} className={`shortcut-recorder${invalid ? ' is-invalid' : ''}`} tabIndex={0} role="group"
      aria-invalid={!!invalid} aria-labelledby="shortcut-recorder-title" aria-describedby="shortcut-recorder-result"
      onKeyDown={onKeyDown}>
      <span id="shortcut-recorder-title" className="ln-sr-only">{t('录制「{0}」的按键', name)}</span>
      {candidate
        ? candidate.kind === 'keyboard'
          ? <ShortcutKeycaps binding={candidate.binding} platform={platform}/>
          : <span className="shortcut-mouse-key">{sideLabel(t, candidate.side)}</span>
        : <span>{t('请按下快捷键')}</span>}
    </div>
    <div className="shortcut-feedback" id="shortcut-recorder-result" aria-live="polite">
      {failure ?? note}
    </div>
    <footer className="ln-form-actions">
      <button type="button" className="ln-action" disabled={busy} onClick={onCancel}>{t('取消')}</button>
      <button type="button" className="ln-action is-primary" disabled={busy || !canSave} onClick={onSave}>
        {saveLabel}
      </button>
    </footer>
  </div>
}

/** 有快捷键接口时的整页内容。 */
function ShortcutBoard({ shortcuts, tasksEnabled }: { shortcuts: Shortcuts; tasksEnabled: boolean }): React.JSX.Element {
  const t = useUiText()
  const { platform, snapshot, record } = shortcuts
  const preferences = snapshot?.preferences
  const [editing, setEditing] = useState<Recorder | null>(null)
  const [resetOpen, setResetOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [saveError, setSaveError] = useState<{ owner: SaveOwner; message: string } | null>(null)
  const [focusRequest, setFocusRequest] = useState<{ owner: SaveOwner; source: Element | null } | null>(null)
  const [toast, setToast] = useState('')
  const [theme, setTheme] = useState<'day' | 'night'>(currentTheme)
  const recorder = useRef<HTMLDivElement>(null)
  const saving = useRef(false)
  const mounted = useRef(true)

  const available = (id: ShortcutActionId): boolean => shortcutAvailable(id, tasksEnabled)
  const sidesFor = (id: ShortcutActionId): ShortcutMouseSide[] => SHORTCUT_MOUSE_SIDES.filter(side => preferences?.mouse[side] === id)
  const focusBinding = (id: ShortcutActionId): void => {
    const selector = shortcutFocusSelector(id)
    requestAnimationFrame(() => selector && document.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true }))
  }

  /** 任务能力被收走时，录制中的“任务”一行也要跟着消失：先在 Host 侧停掉录制，再清本地状态。 */
  useLayoutEffect(() => {
    if (editing?.row.id !== 'tasks' || tasksEnabled) return
    setEditing(null)
    setSaveError(null)
    void record?.(null).catch(() => undefined)
  }, [tasksEnabled, editing?.row.id, record])

  /** 保存结束后把焦点还回同一行（发送方式回 select，恢复默认不抢焦点）。只在用户没有走开时做。 */
  useLayoutEffect(() => {
    if (!focusRequest || busy) return
    setFocusRequest(null)
    // 录制浮层还开着：焦点留在浮层里（SurfaceDialog 的焦点陷阱），不回后台的行。
    if (editing !== null && focusRequest.owner !== 'reset') return
    if (document.activeElement !== focusRequest.source && document.activeElement !== document.body) return
    const selector = shortcutFocusSelector(focusRequest.owner)
    const target = selector ? document.querySelector<HTMLElement>(selector) : null
    target?.focus({ preventScroll: true })
  }, [focusRequest, busy, editing])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // 录制生命周期：打开时聚焦捕获区、把侧键交给 Host 的录制通道；关闭/失焦时收回。
  useEffect(() => {
    if (!editing || !record) return
    recorder.current?.focus()
    void record(side => {
      if (saving.current) return
      setEditing(current => current && withCandidate(current, { kind: 'mouse', side }, null))
      setSaveError(null)
      recorder.current?.focus()
    }).catch(() => { if (mounted.current) setEditing(current => current && { ...current, error: uiAttribute('无法开始录制，请重试。') }) })
    const blur = (): void => setEditing(null)
    window.addEventListener('blur', blur)
    return () => { window.removeEventListener('blur', blur); void record(null).catch(() => undefined) }
  }, [editing?.row.id, record])

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(''), 2500)
    return () => clearTimeout(timer)
  }, [toast])

  const closeEditor = (): void => {
    if (saving.current) return
    setEditing(null)
    if (editing) focusBinding(editing.row.id)
  }

  const save = async (next: ShortcutPreferences, owner: SaveOwner, done?: () => void): Promise<void> => {
    if (saving.current) return
    const sourceFocus = document.activeElement
    saving.current = true
    setBusy(true)
    setSaveError(null)
    setToast('')
    try {
      await shortcuts.save(next)
      if (mounted.current) {
        setToast(t('已保存快捷键设置'))
        done?.()
      }
    } catch (error) {
      if (mounted.current) {
        setSaveError({ owner, message: error instanceof Error ? t(error.message) : t('无法保存快捷键设置，请重试。') })
      }
    } finally {
      saving.current = false
      if (mounted.current) {
        setBusy(false)
        setFocusRequest({ owner, source: sourceFocus })
      }
    }
  }

  const openEditor = (row: Command): void => {
    setTheme(currentTheme())
    setEditing({ row, candidate: null, error: null, restoreIntent: false })
    setSaveError(null)
  }

  const candidate = editing?.candidate ?? null
  const conflict = candidate && editing && preferences
    ? shortcutConflictRow(preferences, editing.row.id, candidate, tasksEnabled)
    : null
  const unchanged = candidate && editing && preferences && !editing.restoreIntent
    && (candidate.kind === 'keyboard' ? preferences.bindings[editing.row.id] === candidate.binding : preferences.mouse[candidate.side] === editing.row.id)

  const commitCandidate = (): void => {
    if (!preferences || !editing || !available(editing.row.id) || !editing.candidate || editing.error || unchanged) return
    const next = shortcutPreferencesWithCandidate(preferences, editing.row.id, editing.candidate, editing.restoreIntent)
    void save(next, editing.row.id, () => setEditing(null))
  }

  /** 恢复一件操作的默认键：默认键被别人占着时先走一次录制确认，避免静默抢走别人的组合键。 */
  const restoreOne = (row: Command): void => {
    if (!preferences || !available(row.id)) return
    if (row.binding && SHORTCUTS.some(other => available(other.id) && other.id !== row.id && preferences.bindings[other.id] === row.binding)) {
      setTheme(currentTheme())
      const restoring: Candidate = { kind: 'keyboard', binding: row.binding }
      setEditing({ row, candidate: restoring, error: null, restoreIntent: true })
      return
    }
    const next = structuredClone(preferences)
    if (row.binding) for (const other of SHORTCUTS) if (other.id !== row.id && next.bindings[other.id] === row.binding) next.bindings[other.id] = null
    next.bindings[row.id] = row.binding
    for (const side of sidesFor(row.id)) next.mouse[side] = null
    void save(next, row.id)
  }

  const clearBinding = (row: Command): void => {
    if (!preferences) return
    void save({ ...preferences, bindings: { ...preferences.bindings, [row.id]: null } }, row.id)
  }

  const clearSide = (row: Command, side: ShortcutMouseSide): void => {
    if (!preferences) return
    void save({ ...preferences, mouse: { ...preferences.mouse, [side]: null } }, row.id)
  }

  const capture = (event: KeyboardEvent<HTMLDivElement>): void => {
    const action = shortcutRecorderAction(event.nativeEvent, platform, busy)
    if (action.kind === 'skip') return
    event.preventDefault()
    event.stopPropagation()
    if (action.kind === 'cancel') { closeEditor(); return }
    if (action.kind === 'commit') { commitCandidate(); return }
    if (action.kind !== 'candidate') return
    setEditing(current => current && withCandidate(current, action.candidate, action.error))
    setSaveError(null)
  }

  const renderRow = (row: Command): React.JSX.Element => {
    const fieldSaveError = saveError?.owner === row.id ? saveError.message : null
    const item = <SettingRow key={row.id} title={t(row.name)}>
      <ShortcutBindingControls
        row={row}
        binding={preferences!.bindings[row.id]}
        sides={sidesFor(row.id)}
        busy={busy}
        platform={platform}
        onEdit={openEditor}
        onClearBinding={clearBinding}
        onClearSide={clearSide}
        onRestore={restoreOne}
      />
    </SettingRow>
    // 只有保存失败时才多一层：提示贴在同一行下面，不加卡片、不挪入口。
    return fieldSaveError
      ? <div className="shortcut-row" key={row.id}>{item}<FormMessage error>{fieldSaveError}</FormMessage></div>
      : item
  }

  const group = (key: Command['group'], title: string, id: string): React.JSX.Element => <SettingsSection id={id} title={t(title)}>
    {SHORTCUTS.filter(row => row.group === key && available(row.id)).map(renderRow)}
  </SettingsSection>

  return <section className="ln-shortcut-settings" aria-busy={busy}>
    <p className="shortcut-hint"><UiText zh={"点击右侧按键区即可录制：按键盘快捷键或鼠标侧键，Enter 保存，Esc 取消。"} /></p>

    {shortcuts.error && <div className="ln-settings-row">
      <FormMessage error>{shortcuts.error}</FormMessage>
      <div className="ln-settings-row-control">
        <button type="button" className="ln-action" onClick={() => { void shortcuts.reload() }}><UiText zh={"重试"} /></button>
      </div>
    </div>}

    {snapshot?.degraded && <FormMessage error>{t('快捷键配置无法读取，暂时使用默认设置。保存后会替换原配置。')}</FormMessage>}

    {!preferences ? <SettingsLoading label={t('正在读取快捷键设置…')} rows={5}/> : <>
      {group('workspace', '会话工作区', 'shortcut-group-workspace')}
      <SettingsSection id="shortcut-group-send" title={t('输入')}>
        <SettingRow title={t('发送消息')} description={t('回车发送，或主修饰键加回车发送。')}>
          <select id="shortcut-send-mode" className="shortcut-select" disabled={busy} aria-label={t('发送消息')}
            value={preferences.sendMode}
            onChange={event => { setEditing(null); void save({ ...preferences, sendMode: event.target.value as ShortcutPreferences['sendMode'] }, 'send') }}>
            <option value="enter">{t('Enter 发送')}</option>
            <option value="primary-enter">{t('{0} + Enter 发送', platform === 'darwin' ? '⌘' : 'Ctrl')}</option>
          </select>
        </SettingRow>
        {saveError?.owner === 'send' && <FormMessage error>{saveError.message}</FormMessage>}
      </SettingsSection>
      {group('navigation', '应用与导航', 'shortcut-group-navigation')}
      {group('files', '查找与文件', 'shortcut-group-files')}
      <div className="shortcut-footer">
        <button type="button" className="ln-action" disabled={busy || JSON.stringify(preferences) === JSON.stringify(defaults)}
          onClick={() => { setTheme(currentTheme()); setEditing(null); setSaveError(null); setResetOpen(true) }}>
          <Icon name="refresh" size={14}/>{t('恢复所有默认设置')}
        </button>
      </div>
    </>}

    <div className={`shortcut-toast${toast ? ' is-visible' : ''}`} role="status" aria-live="polite">
      {toast && <><Icon name="check" size={16}/><span>{toast}</span></>}
    </div>

    <SurfaceDialog
      open={editing !== null}
      title={editing ? t('录制「{0}」的按键', t(editing.row.name)) : t('录制快捷键')}
      description={t('按键盘快捷键或鼠标侧键；Enter 保存，Esc 取消。')}
      theme={theme}
      className="ln-room-dialog shortcut-editor-dialog"
      onClose={closeEditor}
      onOpenAutoFocus={event => { event.preventDefault(); recorder.current?.focus() }}
      onCloseAutoFocus={event => event.preventDefault()}
    >
      {editing && <ShortcutRecorderContent
        recorder={recorder}
        name={t(editing.row.name)}
        candidate={editing.candidate}
        platform={platform}
        invalid={Boolean(editing.error)}
        failure={saveError?.owner === editing.row.id
          ? <FormMessage error>{saveError.message}</FormMessage>
          : editing.error
            ? <FormMessage error>{t(editing.error)}</FormMessage>
            : conflict
              ? <FormMessage error>{t('已用于「{0}」', t(conflict.name))}{' '}
                {t(editing.candidate?.kind === 'mouse'
                  ? '仅转移此侧键，原键盘快捷键保留。'
                  : editing.restoreIntent ? '替换组合键，并清除本项的侧键绑定。' : '仅替换这个组合键，侧键绑定保留。')}</FormMessage>
              : null}
        note={editing.candidate ? <p className="shortcut-record-valid">{t(unchanged ? '已绑定到当前操作' : 'Enter 保存 · Esc 取消')}</p> : null}
        busy={busy}
        canSave={Boolean(editing.candidate) && !editing.error && !unchanged}
        saveLabel={t(busy ? '保存中…' : conflict && !editing.error ? '替换并保存' : '保存')}
        onKeyDown={capture}
        onCancel={closeEditor}
        onSave={commitCandidate}
      />}
    </SurfaceDialog>

    <SurfaceDialog
      open={resetOpen}
      title={t('恢复默认快捷键？')}
      description={t('所有自定义按键将恢复为默认值，鼠标侧键恢复为不绑定，发送方式恢复为 Enter 发送。')}
      theme={theme}
      className="ln-room-dialog shortcut-reset-dialog"
      onClose={() => { if (!busy) setResetOpen(false) }}
    >
      <div className="ln-room-content">
        {saveError?.owner === 'reset' && <FormMessage error>{saveError.message}</FormMessage>}
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" disabled={busy} onClick={() => setResetOpen(false)}>{t('取消')}</button>
          <button type="button" className="ln-action is-danger" disabled={busy}
            onClick={() => { void save(shortcutResetPreferences(), 'reset', () => setResetOpen(false)) }}>{t('恢复默认')}</button>
        </footer>
      </div>
    </SurfaceDialog>
  </section>
}

/**
 * 快捷键设置：先确认这一页到底有没有快捷键接口（浏览器直连没有），再把整页交给有接口的那一侧。
 * 两个分支各自持有自己的 Hook，所以“没有接口”也只是一个如实的空分区，而不是半张表。
 */
export function ShortcutSettings(): React.JSX.Element {
  const shortcuts = useShortcuts()
  const { enabled: tasksEnabled } = useTaskCapability()
  if (!shortcuts) return <ShortcutUnavailable/>
  return <ShortcutBoard shortcuts={shortcuts} tasksEnabled={tasksEnabled}/>
}
