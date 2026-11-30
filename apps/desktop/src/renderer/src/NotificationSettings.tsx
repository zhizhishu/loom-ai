/**
 * 通知设置（LOOM 自有实现）。
 *
 * 这一页只做三件事：把 Host 回答的提醒偏好原样画出来、把用户的一次改动整份提交回去（版本号做
 * CAS）、失败时把真实值要回来并把同一次改动留给「重试」。页面不自造默认值，也不从本地缓存放行：
 * 每一次成功都以 Host 回答的快照为准。
 *
 * 结构是一列：主开关「应用内提醒」一区，会话 / 使命 / 任务三个业务对象各一区。分组与组内分类由
 * `NOTIFICATION_GROUPS` 一处描述，渲染只有一次循环；带状态筛选的分类把自己那张状态表放在自己
 * 那一行下面展开，展开状态只属于这一页。分区、行、开关来自 loom-native 的 SettingsPrimitives，
 * 页面自己不再发明卡片、图标面板或第二层导航。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { NotificationPreference, StoredCommandResult } from '@contracts'
import { useTaskCapability } from './TaskCapabilityProvider'
import { useThreadClient, type ThreadClient } from './camp-client'
import { newCommandId } from '../../shared/command-id'
import { readErrorMessage } from './error-message'
import { FormMessage } from './loom-native/Controls'
import { SettingRow, SettingsLoading, SettingsSaveError, SettingsSection, SettingSwitch } from './loom-native/SettingsPrimitives'
import { NotificationPushSettings } from './NotificationPushSettings'
import { UiText, uiAttribute, useInterfaceLanguage } from './interface-language'

export type NotificationPreferenceKey =
  | 'headsUpEnabled'
  | 'approvalHeadsUpEnabled'
  | 'userMentionHeadsUpEnabled'
  | 'turnCompletedHeadsUpEnabled'
  | 'turnIncompleteHeadsUpEnabled'
  | 'singleChatHeadsUpEnabled'
  | 'missionNeedsYouHeadsUpEnabled'
  | 'missionStatusHeadsUpEnabled'
  | 'taskStatusHeadsUpEnabled'

/** 分类开关以外的第二类值：分组自己的状态清单，写在偏好对象的同名字段上。 */
type StatusFilterKey = 'missionStatuses' | 'taskStatuses'
type SettingKey = NotificationPreferenceKey | StatusFilterKey
type SettingValue = boolean | NotificationPreference[StatusFilterKey]
/** 编辑器的可见保存态；`savingKey` 才是“这一次还在飞”。 */
type SaveStatus = 'idle' | 'saved'
type CategoryKey = Exclude<NotificationPreferenceKey, 'headsUpEnabled'>

interface NotificationCategory {
  key: CategoryKey
  label: string
  description: string
  /** 只有按状态提醒的分类带筛选；它的值仍然存在偏好对象上。 */
  filter?: StatusFilterKey
}

interface NotificationGroup {
  id: 'conversation' | 'mission' | 'task'
  title: string
  categories: readonly NotificationCategory[]
}

interface WriteAttempt {
  key: SettingKey
  value: SettingValue
  controlKey: string
}

/** 一次写入的全部状态：没有第二次身份不同的重试，也没有“乐观成功”。 */
type NotificationWrite =
  | { kind: 'idle' }
  | { kind: 'saving'; attempt: WriteAttempt }
  | { kind: 'saved'; attempt: WriteAttempt }
  | { kind: 'failed'; attempt: WriteAttempt; message: string }

/** 平台的协议值 → 这一页显示的中文。数组顺序就是显示顺序。 */
const STATUS_VALUES: Readonly<Record<StatusFilterKey, readonly { value: string; label: string }[]>> = {
  missionStatuses: [
    { value: 'completed', label: '已完成' },
    { value: 'in_progress', label: '进行中' },
    { value: 'not_started', label: '未开始' }
  ],
  taskStatuses: [
    { value: 'completed', label: '已完成' },
    { value: 'blocked', label: '受阻' },
    { value: 'cancelled', label: '已取消' },
    { value: 'in_progress', label: '进行中' },
    { value: 'pending', label: '待开始' }
  ]
}

const NOTIFICATION_GROUPS: readonly NotificationGroup[] = [
  {
    id: 'conversation',
    title: '会话',
    categories: [
      { key: 'approvalHeadsUpEnabled', label: '待审批', description: '公共会话或单聊有权限请求时提醒' },
      { key: 'userMentionHeadsUpEnabled', label: '提到你', description: '队员在公共会话中明确提到你' },
      { key: 'turnCompletedHeadsUpEnabled', label: '本轮完成', description: '本次消息引发的全部协作结束后，只提醒一次' },
      { key: 'singleChatHeadsUpEnabled', label: '单聊回复', description: '队员在单聊中完成回复时提醒' },
      { key: 'turnIncompleteHeadsUpEnabled', label: '执行未完成', description: '公共会话或单聊失败、未完成时提醒' }
    ]
  },
  {
    id: 'mission',
    title: '使命',
    categories: [
      { key: 'missionNeedsYouHeadsUpEnabled', label: '使命需要你', description: '使命进入“需要你”状态时提醒' },
      {
        key: 'missionStatusHeadsUpEnabled',
        label: '使命状态变更',
        description: '使命进入所选状态时提醒',
        filter: 'missionStatuses'
      }
    ]
  },
  {
    id: 'task',
    title: '任务',
    categories: [
      {
        key: 'taskStatusHeadsUpEnabled',
        label: '任务状态变更',
        description: '任务进入所选状态时提醒',
        filter: 'taskStatuses'
      }
    ]
  }
]

/**
 * 保存后要回到的那一列：现行设置页滚动 `.ln-settings-body`。
 * 旧 `.settings-panel-notifications` 外壳已经退役，不再作为回退选择器。
 */
export const NOTIFICATION_SCROLL_CONTAINER = '.ln-settings-body'

/** `[data-notification-preference]` 挂在开关外面那一层（原语签名不接 ref），焦点要落到里面真正的
 * 控件上：缓存值被回滚之后，用户要能直接在同一次改动上再试。 */
export function notificationPreferenceControl(controlKey: string): HTMLElement | null {
  const host = document.querySelector<HTMLElement>(`[data-notification-preference="${controlKey}"]`)
  if (!host) return null
  if (host.matches('button, input, select, textarea')) return host
  return host.querySelector<HTMLElement>('button, input')
}

/** Apply one editor change locally; the service below sends the same value to Core. */
export function applyNotificationPreferenceChange(
  preference: NotificationPreference,
  key: SettingKey,
  value: SettingValue
): NotificationPreference {
  return { ...preference, [key]: value }
}

/** One full preference write, including the version the editor loaded. */
export async function saveNotificationPreference(
  client: Pick<ThreadClient, 'request'>,
  preference: NotificationPreference,
  key: SettingKey,
  value: SettingValue
): Promise<{ next: NotificationPreference; result: StoredCommandResult }> {
  const next = applyNotificationPreferenceChange(preference, key, value)
  const result = await client.request<StoredCommandResult>(
    'notifications.preference.update',
    {
      commandId: newCommandId(),
      command: {
        expectedVersion: preference.version,
        headsUpEnabled: next.headsUpEnabled,
        approvalHeadsUpEnabled: next.approvalHeadsUpEnabled,
        userMentionHeadsUpEnabled: next.userMentionHeadsUpEnabled,
        turnCompletedHeadsUpEnabled: next.turnCompletedHeadsUpEnabled,
        turnIncompleteHeadsUpEnabled: next.turnIncompleteHeadsUpEnabled,
        singleChatHeadsUpEnabled: next.singleChatHeadsUpEnabled,
        missionNeedsYouHeadsUpEnabled: next.missionNeedsYouHeadsUpEnabled,
        missionStatusHeadsUpEnabled: next.missionStatusHeadsUpEnabled,
        taskStatusHeadsUpEnabled: next.taskStatusHeadsUpEnabled,
        missionStatuses: next.missionStatuses,
        taskStatuses: next.taskStatuses
      }
    }
  )
  return { next, result }
}

/** UI decision parsed from one stored-command receipt of a preference save. */
export type NotificationSaveReceipt =
  | { kind: 'saved'; preference: NotificationPreference }
  | { kind: 'conflict'; current: NotificationPreference | null }
  | { kind: 'failed' }

/** Parse one save receipt; anything but applied with a valid payload must not count as success. */
export function parseNotificationSaveReceipt(result: StoredCommandResult): NotificationSaveReceipt {
  if (result.status === 'applied') {
    const preference = preferenceFromUnknown(result.payload)
    return preference ? { kind: 'saved', preference } : { kind: 'failed' }
  }
  return { kind: 'conflict', current: preferenceFromUnknown(result.payload) }
}

/**
 * 通知页的读写模型：读到的偏好、这次写入的四种状态、以及“重试就是再提交同一次改动”。
 *
 * 写入一律整份提交（Host 用 `expectedVersion` 做 CAS），所以这一页没有局部补丁：成功按 Host
 * 回答的快照覆盖，冲突/失败按重新读到的真实值覆盖；重新读也失败时保留最近一次确认过的值，
 * 不清空已经读到的内容。滚动位置与控件焦点只在这次改动自己的控件上恢复。
 */
function useNotificationPreferenceWrite(client: ThreadClient): {
  preference: NotificationPreference | null
  loading: boolean
  readError: string | null
  savingKey: SettingKey | null
  saveStatus: SaveStatus
  saveError: string | null
  reload(): Promise<void>
  change(key: SettingKey, value: SettingValue, controlKey?: string): void
  retry(): void
} {
  const [preference, setPreference] = useState<NotificationPreference | null>(null)
  const [loading, setLoading] = useState(true)
  const [readError, setReadError] = useState<string | null>(null)
  const [write, setWrite] = useState<NotificationWrite>({ kind: 'idle' })
  const pendingControl = useRef<{ key: SettingKey; controlKey: string; scrollTop: number | null } | null>(null)
  const savedTimer = useRef<number | null>(null)

  const clearSavedTimer = useCallback((): void => {
    if (savedTimer.current === null) return
    window.clearTimeout(savedTimer.current)
    savedTimer.current = null
  }, [])

  const restoreControl = useCallback((key: SettingKey): void => {
    const pending = pendingControl.current
    if (!pending || pending.key !== key) return
    window.requestAnimationFrame(() => {
      const panel = document.querySelector<HTMLElement>(NOTIFICATION_SCROLL_CONTAINER)
      if (panel && pending.scrollTop !== null) panel.scrollTop = pending.scrollTop
      notificationPreferenceControl(pending.controlKey)?.focus({ preventScroll: true })
    })
  }, [])

  const read = useCallback(async (): Promise<NotificationPreference> => {
    return assertPreference(await client.request<NotificationPreference>('notifications.preference.get'))
  }, [client])

  const reload = useCallback(async (): Promise<void> => {
    setLoading(true)
    setReadError(null)
    try {
      setPreference(await read())
    } catch (error) {
      setReadError(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [read])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => clearSavedTimer, [clearSavedTimer])

  const submit = async (attempt: WriteAttempt): Promise<void> => {
    if (!preference || write.kind === 'saving') return
    const { key, value, controlKey } = attempt
    // 改动前的快照既是这次 CAS 的版本，也是重新读失败时的最后一道回退基线。
    const previous = preference
    const optimistic = applyNotificationPreferenceChange(previous, key, value)
    let knownState = previous
    const panel = document.querySelector<HTMLElement>(NOTIFICATION_SCROLL_CONTAINER)
    pendingControl.current = { key, controlKey, scrollTop: panel?.scrollTop ?? null }
    clearSavedTimer()
    setPreference(optimistic)
    setWrite({ kind: 'saving', attempt })
    restoreControl(key)

    try {
      const { result } = await saveNotificationPreference(client, previous, key, value)
      const receipt = parseNotificationSaveReceipt(result)
      if (receipt.kind === 'saved') {
        // 只有 applied 且 payload 有效的回执才算保存成功；显示的是 Host 的快照，不是乐观值。
        setPreference(receipt.preference)
        setWrite({ kind: 'saved', attempt })
        savedTimer.current = window.setTimeout(() => {
          setWrite({ kind: 'idle' })
          savedTimer.current = null
        }, 1800)
      } else {
        if (receipt.kind === 'conflict' && receipt.current) {
          knownState = receipt.current
          setPreference(receipt.current)
        }
        throw new Error(receipt.kind === 'conflict'
          ? uiAttribute('设置已在其他窗口更新，请检查当前值后重试。')
          : uiAttribute('通知设置合同不兼容。'))
      }
    } catch (nextError) {
      let message = errorMessage(nextError)
      try {
        setPreference(await read())
      } catch {
        setPreference(knownState)
        message = uiAttribute('{0} 当前值暂时无法重新读取。', message)
      }
      setWrite({ kind: 'failed', attempt, message })
    } finally {
      restoreControl(key)
    }
  }

  return {
    preference,
    loading,
    readError,
    savingKey: write.kind === 'saving' ? write.attempt.key : null,
    saveStatus: write.kind === 'saved' ? 'saved' : 'idle',
    saveError: write.kind === 'failed' ? write.message : null,
    reload,
    change: (key, value, controlKey = key) => { void submit({ key, value, controlKey }) },
    retry: () => {
      if (write.kind === 'failed') void submit(write.attempt)
    }
  }
}

/**
 * 通知页：主开关一区 + 三个业务分组。
 *
 * 还没读到值的时候既不是“全关”也不是空表：读取态自带可访问名，读取失败只留一句实话和一次
 * 重新读取，绝不先画一排默认开关。推送分区由 Host 端口决定有没有（浏览器直连没有这一步）。
 */
export function NotificationSettings(): React.JSX.Element {
  const client = useThreadClient()
  const push = client.pushNotifications ?? null
  const store = useNotificationPreferenceWrite(client)

  return (
    <>
      {store.loading && !store.preference && (
        <SettingsLoading label={uiAttribute("正在读取提醒设置…")} rows={6}/>
      )}
      {!store.loading && !store.preference && (
        <div className="ln-settings-row">
          <FormMessage error>{store.readError ?? uiAttribute("提醒设置暂时不可用。")}</FormMessage>
          <div className="ln-settings-row-control">
            <button type="button" className="ln-action" onClick={() => void store.reload()}><UiText zh={"重试"} /></button>
          </div>
        </div>
      )}
      {store.preference && (
        <NotificationPreferenceEditor
          preference={store.preference}
          savingKey={store.savingKey}
          saveStatus={store.saveStatus}
          error={store.saveError}
          onChange={store.change}
          onRetry={store.retry}
        />
      )}
      {push && <NotificationPushSettings port={push} />}
    </>
  )
}

/**
 * 一页不是一叠卡片：主开关分区之后就是三个业务分组，它们是页面内容列的直接兄弟，
 * 行间距交给 `.ln-settings-content` 的节奏，不给页面加第二层容器。
 *
 * `savingKey` 只锁“正在飞的那一次”：同一时刻另一条开关走原生 `disabled`（这次真的不能改），
 * 正在飞的那一条走 `aria-disabled`（仍在 Tab 顺序与焦点环里，但不接受第二次提交）。
 * 保存失败时错误就在主开关分区下面，值已经回到后端真实值，重试复用的还是这一次提交。
 */
export function NotificationPreferenceEditor({
  preference,
  savingKey,
  saveStatus,
  error,
  onChange,
  onRetry
}: {
  preference: NotificationPreference
  savingKey: SettingKey | null
  saveStatus: SaveStatus
  error: string | null
  onChange(key: SettingKey, checked: SettingValue, controlKey?: string): void
  onRetry(): void
}): React.JSX.Element {
  const tasks = useTaskCapability()
  // 每张状态表各自展开：打开使命的状态表不会把任务那张关上。
  const [openFilters, setOpenFilters] = useState<readonly StatusFilterKey[]>([])
  const toggleFilter = (filter: StatusFilterKey): void => {
    setOpenFilters(current => current.includes(filter)
      ? current.filter(item => item !== filter)
      : [...current, filter])
  }
  const headsUpEnabled = preference.headsUpEnabled
  const statusLabel = savingKey ? uiAttribute('保存中…') : saveStatus === 'saved' ? uiAttribute('已保存') : null
  const groups = NOTIFICATION_GROUPS.filter(group => tasks.enabled || group.id !== 'task')

  return (
    <>
      <SettingsSection
        id="settings-notifications-master"
        title={uiAttribute("应用内提醒")}
        description={uiAttribute("正在查看的会话保持安静；重新开启提醒时不补弹旧消息。")}
      >
        <SettingRow
          title={uiAttribute("应用内提醒")}
          description={headsUpEnabled ? uiAttribute("已开启") : uiAttribute("已关闭")}
        >
          <span
            className="ln-settings-value"
            role={statusLabel ? 'status' : undefined}
            aria-hidden={statusLabel ? undefined : true}
          >
            {statusLabel ?? ''}
          </span>
          <span data-notification-preference="headsUpEnabled">
            <SettingSwitch
              label={uiAttribute("应用内提醒")}
              checked={headsUpEnabled}
              disabled={Boolean(savingKey && savingKey !== 'headsUpEnabled')}
              busy={savingKey === 'headsUpEnabled'}
              onChange={(checked) => onChange('headsUpEnabled', checked)}
            />
          </span>
        </SettingRow>
        {error && (
          <SettingsSaveError message={error} retryLabel={uiAttribute('重试')} onRetry={onRetry}/>
        )}
      </SettingsSection>

      {groups.map(group => (
        <NotificationGroupSection
          key={group.id}
          group={group}
          preference={preference}
          savingKey={savingKey}
          headsUpEnabled={headsUpEnabled}
          openFilters={openFilters}
          onToggleFilter={toggleFilter}
          onChange={onChange}
        />
      ))}
    </>
  )
}

/** 一个业务对象一区：组标题写真实计数，组内一条分类一行。 */
function NotificationGroupSection({
  group,
  preference,
  savingKey,
  headsUpEnabled,
  openFilters,
  onToggleFilter,
  onChange
}: {
  group: NotificationGroup
  preference: NotificationPreference
  savingKey: SettingKey | null
  headsUpEnabled: boolean
  openFilters: readonly StatusFilterKey[]
  onToggleFilter(filter: StatusFilterKey): void
  onChange(key: SettingKey, checked: SettingValue, controlKey?: string): void
}): React.JSX.Element {
  const enabledCount = group.categories.filter(category => preference[category.key]).length
  const state = headsUpEnabled ? uiAttribute("已开启") : uiAttribute("已保留")

  return (
    <SettingsSection
      id={`notification-scenario-${group.id}`}
      title={uiAttribute(group.title)}
      description={uiAttribute("{0} / {1} 项{2}", String(enabledCount), String(group.categories.length), state)}
    >
      {group.categories.map(category => (
        <NotificationCategoryRow
          key={category.key}
          category={category}
          groupTitle={uiAttribute(group.title)}
          preference={preference}
          savingKey={savingKey}
          headsUpEnabled={headsUpEnabled}
          expanded={category.filter !== undefined && openFilters.includes(category.filter)}
          onToggleFilter={onToggleFilter}
          onChange={onChange}
        />
      ))}
    </SettingsSection>
  )
}

/**
 * 一条分类：开关在自己那一行右端；带状态筛选的分类把它那张表放在同一行下面展开，
 * 展开与收起不换页、不动别的行。
 */
function NotificationCategoryRow({
  category,
  groupTitle,
  preference,
  savingKey,
  headsUpEnabled,
  expanded,
  onToggleFilter,
  onChange
}: {
  category: NotificationCategory
  groupTitle: string
  preference: NotificationPreference
  savingKey: SettingKey | null
  headsUpEnabled: boolean
  expanded: boolean
  onToggleFilter(filter: StatusFilterKey): void
  onChange(key: SettingKey, checked: SettingValue, controlKey?: string): void
}): React.JSX.Element {
  const row = (
    <SettingRow
      title={uiAttribute(category.label)}
      description={uiAttribute(category.description)}
    >
      <span data-notification-preference={category.key}>
        <SettingSwitch
          label={uiAttribute(category.label)}
          checked={preference[category.key]}
          disabled={!headsUpEnabled || Boolean(savingKey && savingKey !== category.key)}
          busy={savingKey === category.key}
          onChange={(checked) => onChange(category.key, checked)}
        />
      </span>
    </SettingRow>
  )
  const filter = category.filter
  // 没有筛选的分类就是一行：不为“以后可能要加筛选”预留空容器。
  if (!filter) return row

  return (
    <div className="ln-settings-block">
      {row}
      <NotificationStatusFilter
        filter={filter}
        groupTitle={groupTitle}
        selected={preference[filter]}
        selectable={headsUpEnabled && preference[category.key]}
        savingKey={savingKey}
        expanded={expanded}
        onToggle={() => onToggleFilter(filter)}
        onSelect={(value, checked) => {
          const next = STATUS_VALUES[filter]
            .filter(option => option.value === value ? checked : (preference[filter] as string[]).includes(option.value))
            .map(option => option.value)
          onChange(filter, next as NotificationPreference[StatusFilterKey], `${filter}:${value}`)
        }}
      />
    </div>
  )
}

/**
 * 分类的“选择状态”披露：一行摘要 + 展开后的勾选表。
 *
 * 摘要按协议顺序拼已经选中的中文，没有选中时说实话。主开关关掉、分类自己关掉，或者别的写入
 * 还在飞的时候不能改；正在飞的是这张表自己时，勾选框仍在 Tab 顺序里（`aria-disabled`）但点击
 * 一律丢弃，所以同一次改动不会提交第二次。
 */
function NotificationStatusFilter({
  filter,
  groupTitle,
  selected,
  selectable,
  savingKey,
  expanded,
  onToggle,
  onSelect
}: {
  filter: StatusFilterKey
  groupTitle: string
  selected: readonly string[]
  selectable: boolean
  savingKey: SettingKey | null
  expanded: boolean
  onToggle(): void
  onSelect(value: string, checked: boolean): void
}): React.JSX.Element {
  const language = useInterfaceLanguage()
  const summary = STATUS_VALUES[filter]
    .filter(option => selected.includes(option.value))
    .map(option => uiAttribute(option.label))
    .join(language === 'en' ? ', ' : '、') || uiAttribute('未选择状态')
  const optionsLocked = !selectable || Boolean(savingKey && savingKey !== filter)

  return (
    <div className="notification-status-filter">
      <button
        type="button"
        className="notification-filter-toggle"
        aria-expanded={expanded}
        disabled={!selectable || Boolean(savingKey)}
        data-notification-preference={filter}
        onClick={onToggle}
      >
        <span>{summary}</span>
        <span>{expanded ? uiAttribute('收起') : uiAttribute('选择状态')}</span>
      </button>
      {expanded && (
        <div
          className="notification-filter-options"
          role="group"
          aria-label={`${groupTitle} ${uiAttribute('提醒状态')}`}
        >
          {STATUS_VALUES[filter].map(option => (
            <label key={option.value}>
              <input
                type="checkbox"
                checked={selected.includes(option.value)}
                data-notification-preference={`${filter}:${option.value}`}
                disabled={optionsLocked}
                aria-disabled={Boolean(savingKey) || undefined}
                onClick={event => { if (savingKey) event.preventDefault() }}
                onChange={event => onSelect(option.value, event.target.checked)}
              />
              {uiAttribute(option.label)}
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

const PREFERENCE_FLAGS: readonly NotificationPreferenceKey[] = [
  'headsUpEnabled',
  'approvalHeadsUpEnabled',
  'userMentionHeadsUpEnabled',
  'turnCompletedHeadsUpEnabled',
  'turnIncompleteHeadsUpEnabled',
  'singleChatHeadsUpEnabled',
  'missionNeedsYouHeadsUpEnabled',
  'missionStatusHeadsUpEnabled',
  'taskStatusHeadsUpEnabled'
]

const STATUS_FILTER_KEYS: readonly StatusFilterKey[] = ['missionStatuses', 'taskStatuses']

/**
 * Host 回答的偏好：字段全在、类型全对才认。少一个开关、多一个不属于自己的状态值都是“合同不是
 * 这一版”，页面宁可说合同不兼容，也不拿半份数据当默认值继续画。
 */
export function preferenceFromUnknown(value: unknown): NotificationPreference | null {
  if (!value || typeof value !== 'object') return null
  const candidate = value as Record<string, unknown>
  for (const flag of PREFERENCE_FLAGS) if (typeof candidate[flag] !== 'boolean') return null
  for (const filter of STATUS_FILTER_KEYS) if (!validStatusFilter(candidate[filter], filter)) return null
  if (typeof candidate.version !== 'number') return null
  if (typeof candidate.updatedAt !== 'string') return null
  return candidate as unknown as NotificationPreference
}

/** 状态清单只接受本页认识的协议值，且不重复。 */
function validStatusFilter(value: unknown, key: StatusFilterKey): value is string[] {
  return Array.isArray(value)
    && new Set(value).size === value.length
    && value.every(status => STATUS_VALUES[key].some(option => option.value === status))
}

function assertPreference(value: unknown): NotificationPreference {
  const preference = preferenceFromUnknown(value)
  if (!preference) throw new Error(uiAttribute('通知设置合同不兼容。'))
  return preference
}

function errorMessage(error: unknown): string {
  return readErrorMessage(error)
}
