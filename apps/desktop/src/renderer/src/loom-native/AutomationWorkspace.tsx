/**
 * 定时任务主页：列表 + 编辑器 + 运行历史，全部走既有 `automations.*` 命令。
 *
 * Ported from Mikka `components/automations/automations-page.tsx` and
 * `automation-editor.tsx`, commit a7d2d4c8932a09993ccf1daa88065df73b000746.
 * Copyright (c) 2026 Aspectly Labs and Mikka contributors, MIT.
 * Mikka's bot / cloud machine / event triggers / webhook fields are not ported.
 */
import './automation-workspace.css'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  AutomationListPage,
  AutomationNotifyChannel,
  AutomationRunListPage,
  AutomationRunSummary,
  AutomationSchedulePreview,
  AutomationSchedulePreviewQuery,
  AutomationView,
  CoreMethod,
  CreateAutomationCommand,
  StoredCommandResult,
  UpdateAutomationCommand,
  WorkspaceSelection
} from '@contracts'
import type { ThreadClient } from '../camp-client'
import type { BusinessEnvironment } from '../business-environment'
import type { AgentProfile } from './types'
import { displayAgentName } from '../seed-copy'
import { useUiText } from '../interface-language'
import { uiAttribute } from '../interface-language'
import { readErrorMessage } from '../error-message'
import { Icon, IconButton } from './icons'
import { UnsavedNotice } from './Controls'
import {
  AUTOMATION_WEEKDAYS,
  CRON_PROBLEM,
  definitionFrom,
  draftFrom,
  emptyDraft,
  presetRuleSummary,
  scheduleFromDraft,
  schedulePreviewExpression,
  scheduleSummary,
  selectPreset,
  toggleNotifyChannel,
  toggleWeekdaySelection,
  type AutomationDraft,
  type AutomationPreset
} from './automation-draft'

/** One explicit trigger result; `threadId` is the new run thread when started. */
export interface AutomationRunLaunch {
  status: 'started' | 'failed' | 'skipped'
  threadId: string | null
  runId: string
  reason: string | null
}

export type AutomationStatusFilter = 'all' | 'enabled' | 'closed'

type AutomationMutationMethod =
  | 'automations.create'
  | 'automations.update'
  | 'automations.close'
  | 'automations.delete'
  | 'automations.run'

export interface AutomationService {
  list(query?: { status?: AutomationStatusFilter; query?: string; cursor?: string; limit?: number }): Promise<AutomationListPage>
  get(id: string): Promise<AutomationView | null>
  previewSchedule(query: AutomationSchedulePreviewQuery): Promise<AutomationSchedulePreview>
  create(command: CreateAutomationCommand): Promise<Record<string, unknown>>
  update(command: UpdateAutomationCommand): Promise<Record<string, unknown>>
  close(id: string, expectedVersion: number): Promise<Record<string, unknown>>
  remove(id: string, expectedVersion: number): Promise<Record<string, unknown>>
  run(id: string): Promise<AutomationRunLaunch>
  runs(id: string, cursor?: string): Promise<AutomationRunListPage>
}

const isEnvelope = (value: StoredCommandResult | { result: StoredCommandResult }): value is { result: StoredCommandResult } =>
  typeof (value as { result?: unknown }).result === 'object' && (value as { result?: unknown }).result !== null

/** Thin wrapper: transport failures throw, rejected commands throw their Core code. */
export function createAutomationService(client: Pick<ThreadClient, 'request'>): AutomationService {
  const request = <T,>(method: CoreMethod, params?: unknown): Promise<T> => client.request<T>(method, params)
  const mutate = async (method: AutomationMutationMethod, command: unknown): Promise<Record<string, unknown>> => {
    const response = await request<StoredCommandResult | { result: StoredCommandResult }>(method, {
      commandId: crypto.randomUUID(),
      command
    })
    const stored = isEnvelope(response) ? response.result : response
    if (stored.status === 'rejected') throw new Error(stored.code || 'command rejected')
    return stored.payload
  }
  return {
    list: query => request<AutomationListPage>('automations.list', query ?? {}),
    get: id => request<AutomationView | null>('automations.get', { automationId: id }),
    previewSchedule: query => request<AutomationSchedulePreview>('automations.previewSchedule', query),
    create: command => mutate('automations.create', command),
    update: command => mutate('automations.update', command),
    close: (id, expectedVersion) => mutate('automations.close', { automationId: id, expectedVersion }),
    remove: (id, expectedVersion) => mutate('automations.delete', { automationId: id, expectedVersion }),
    run: async id => (await mutate('automations.run', { automationId: id })) as unknown as AutomationRunLaunch,
    runs: (id, cursor) => request<AutomationRunListPage>('automations.runs.list', {
      automationId: id,
      ...(cursor === undefined ? {} : { cursor })
    })
  }
}

const CHANNELS: readonly AutomationNotifyChannel[] = ['feishu', 'lark', 'dingtalk']
const channelLabel = (channel: AutomationNotifyChannel): string => uiAttribute({
  feishu: '飞书', lark: 'Lark', dingtalk: '钉钉'
}[channel])

const RUN_STATUS: Record<AutomationRunSummary['status'], string> = {
  running: '运行中',
  cancelling: '正在取消',
  completed: '已完成',
  failed: '失败',
  skipped: '已跳过'
}

/** Inline, target-clock preview adapted from PiBot's BotSchedules.tsx (see THIRD_PARTY_NOTICES.md). */
function NextRunsPreview({ draft, service, paused }: {
  draft: AutomationDraft
  service: Pick<AutomationService, 'previewSchedule'>
  paused: boolean
}) {
  const t = useUiText()
  const schedule = scheduleFromDraft(draft)
  const scheduleKind = draft.scheduleKind
  const scheduleExpr = 'schedule' in schedule ? schedulePreviewExpression(schedule.schedule) : null
  const [preview, setPreview] = useState<AutomationSchedulePreview | 'unavailable' | null>(null)
  const generation = useRef(0)

  useEffect(() => {
    const current = ++generation.current
    setPreview(null)
    if (scheduleExpr === null) return
    const timer = setTimeout(() => {
      void service.previewSchedule({ scheduleKind, scheduleExpr, timezone: 'local' }).then(
        result => { if (current === generation.current) setPreview(result) },
        () => { if (current === generation.current) setPreview('unavailable') }
      )
    }, 250)
    return () => {
      clearTimeout(timer)
      ++generation.current // Discard in-flight replies, including during the next debounce or after unmount.
    }
  }, [service, scheduleKind, scheduleExpr])

  let content: ReactNode
  if ('missing' in schedule) {
    content = schedule.missing === 'cron' ? t(CRON_PROBLEM)
      : schedule.missing === 'date' ? t('请选择日期')
      : schedule.missing === 'day' ? t('请选择每月第几日')
      : schedule.missing === 'weekday' ? t('请选择星期')
      : t('请选择时间')
  } else if (preview === null) {
    content = t('正在确认运行时间…')
  } else if (preview === 'unavailable') {
    content = t('暂时无法预览运行时间')
  } else if (preview.status === 'invalid') {
    content = t('这个时间无法运行：{0}', preview.message)
  } else if (!preview.occurrences.length) {
    content = scheduleKind === 'manual' ? t('手动启动后才会运行') : t('没有可用的运行时间，请检查日期')
  } else {
    // Keep Core's wall time and offset together; Date.toLocaleString() would convert to the browser zone.
    content = <ol>{preview.occurrences.slice(0, 5).map(at =>
      <li key={at}><time dateTime={at}>{at.slice(0, 10)} {at.slice(11, 16)} <small>UTC{at.slice(-6)}</small></time></li>
    )}</ol>
  }

  return <section className="ln-automation-preview" aria-label={t('接下来 5 次运行')}>
    <h3>{t('接下来 5 次运行')}</h3>
    <small data-schedule-rule>{presetRuleSummary(draft)}</small>
    <small>{paused ? t('任务已停用，预览按运行设备的当地时间显示') : t('按运行任务的设备时间显示')}</small>
    <div role="status">{content}</div>
  </section>
}

export function AutomationWorkspace({ environment, agents, theme, onOpenThread, onDirtyChange }: {
  theme?: 'day' | 'night'
  environment: Pick<BusinessEnvironment, 'client' | 'selectWorkspaceDirectory'>
  agents: readonly AgentProfile[]
  /** Open a run thread through the app's ordinary conversation navigation. */
  onOpenThread(id: string): void
  /** Lets the page owner guard other navigation while the form has unsaved edits. */
  onDirtyChange?(dirty: boolean): void
}) {
  const t = useUiText()
  const service = useMemo(() => createAutomationService(environment.client), [environment.client])
  const members = useMemo(() => agents.filter(agent => agent.presence !== 'removed'), [agents])
  const defaultMemberId = members[0]?.agentId ?? ''

  const [status, setStatus] = useState<AutomationStatusFilter>('all')
  const [query, setQuery] = useState('')
  const [appliedQuery, setAppliedQuery] = useState('')
  const [page, setPage] = useState<AutomationListPage | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [missing, setMissing] = useState(false)
  const [receipt, setReceipt] = useState('')
  const [loadingRuns, setLoadingRuns] = useState(false)
  const listTicket = useRef(0)
  const runsTicket = useRef(0)
  const [runNotice, setRunNotice] = useState<{ status: AutomationRunLaunch['status']; text: string } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [pendingSelection, setPendingSelection] = useState<{ view: AutomationView | null } | null>(null)

  const [selected, setSelected] = useState<AutomationView | null>(null)
  const [draft, setDraft] = useState<AutomationDraft>(() => emptyDraft(defaultMemberId))
  const [channels, setChannels] = useState<AutomationNotifyChannel[]>([])
  const [baseline, setBaseline] = useState(() => JSON.stringify({ draft: emptyDraft(defaultMemberId), channels: [] }))
  const [runs, setRuns] = useState<AutomationRunSummary[]>([])
  const [runCursor, setRunCursor] = useState<string | null>(null)

  const dirty = useMemo(() => JSON.stringify({ draft, channels }) !== baseline, [draft, channels, baseline])
  const reportDirty = useRef(onDirtyChange)
  reportDirty.current = onDirtyChange
  useEffect(() => { reportDirty.current?.(dirty) }, [dirty])

  const describe = (failure: unknown) => readErrorMessage(failure, uiAttribute('操作未完成'))

  const loadRuns = async (automationId: string, cursor?: string) => {
    const ticket = ++runsTicket.current
    setLoadingRuns(true)
    try {
      const next = await service.runs(automationId, cursor)
      if (ticket !== runsTicket.current) return
      setRuns(current => cursor === undefined ? next.runs : [...current, ...next.runs])
      setRunCursor(next.nextCursor)
    } catch (failure) {
      if (ticket === runsTicket.current) setError(describe(failure))
    } finally {
      if (ticket === runsTicket.current) setLoadingRuns(false)
    }
  }

  const load = async (cursor?: string) => {
    const ticket = ++listTicket.current
    setLoading(true)
    try {
      const next = await service.list({ status, ...(appliedQuery ? { query: appliedQuery } : {}), ...(cursor ? { cursor } : {}) })
      if (ticket !== listTicket.current) return
      setPage(previous => cursor && previous ? { ...next, automations: [...previous.automations, ...next.automations] } : next)
    } catch (failure) {
      if (ticket !== listTicket.current) return
      if (!cursor) setPage(null)
      setError(describe(failure))
    } finally {
      if (ticket === listTicket.current) setLoading(false)
    }
  }

  useEffect(() => { void load(); return () => { ++listTicket.current } }, [service, status, appliedQuery])

  const applySelection = (view: AutomationView | null) => {
    const nextDraft = view ? draftFrom(view) : emptyDraft(defaultMemberId)
    const nextChannels = view ? [...view.notifyChannels] : []
    setSelected(view)
    setDraft(nextDraft)
    setChannels(nextChannels)
    setBaseline(JSON.stringify({ draft: nextDraft, channels: nextChannels }))
    setMissing(false)
    setReceipt('')
    setRunNotice(null)
    ++runsTicket.current
    setLoadingRuns(false)
    setConfirmDelete(false)
    setRuns([])
    setRunCursor(null)
    if (view) void loadRuns(view.automationId)
  }

  /** Switching rows with unsaved edits asks before the draft is dropped. */
  const choose = (view: AutomationView | null) => {
    if (dirty) setPendingSelection({ view })
    else applySelection(view)
  }

  const reloadSelected = async () => {
    if (!selected || busy) return
    setBusy(true)
    try {
      const fresh = await service.get(selected.automationId)
      choose(fresh)
    } catch (failure) {
      setError(describe(failure))
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    if ('missing' in built || !members.some(member => member.agentId === draft.memberId)) { setMissing(true); return }
    setBusy(true)
    setError(null)
    setReceipt('')
    setMissing(false)
    try {
      if (selected) {
        // Only the fields this editor owns: notify channels and thread naming stay as Core holds them.
        await service.update({
          automationId: selected.automationId,
          expectedVersion: selected.version,
          name: built.definition.name,
          prompt: built.definition.prompt,
          memberId: built.definition.memberId,
          projectRef: built.definition.projectRef,
          schedule: built.definition.schedule
        })
        const fresh = await service.get(selected.automationId)
        applySelection(fresh)
      } else {
        await service.create(built.definition)
        applySelection(null)
      }
      setReceipt(t('定时任务已保存'))
      await load()
    } catch (failure) {
      setError(describe(failure))
    } finally {
      setBusy(false)
    }
  }

  const runOnce = async () => {
    if (!selected) return
    setBusy(true); setRunNotice(null); setError(null); setReceipt('')
    try {
      const launch = await service.run(selected.automationId)
      const baseText = launch.status === 'started'
        ? uiAttribute('任务已开始')
        : launch.status === 'failed' ? uiAttribute('任务启动失败') : uiAttribute('已跳过这次运行')
      setRunNotice({
        status: launch.status,
        text: launch.reason ? `${baseText} · ${launch.reason}` : baseText
      })
      await Promise.all([load(), loadRuns(selected.automationId)])
      if (launch.status === 'started' && launch.threadId) onOpenThread(launch.threadId)
    } catch (failure) {
      setError(describe(failure))
    } finally {
      setBusy(false)
    }
  }

  const setEnabled = async (enabled: boolean) => {
    if (!selected) return
    setBusy(true)
    try {
      setError(null); setReceipt('')
      await service.update({ automationId: selected.automationId, expectedVersion: selected.version, enabled })
      const fresh = await service.get(selected.automationId)
      if (fresh) applySelection(fresh)
      await load()
    } catch (failure) {
      setError(describe(failure))
    } finally {
      setBusy(false)
    }
  }

  const closeAutomation = async () => {
    if (!selected) return
    setBusy(true)
    try {
      setError(null); setReceipt('')
      await service.close(selected.automationId, selected.version)
      const fresh = await service.get(selected.automationId)
      if (fresh) applySelection(fresh)
      await load()
    } catch (failure) {
      setError(describe(failure))
    } finally {
      setBusy(false)
    }
  }

  const removeAutomation = async () => {
    if (!selected) return
    setBusy(true)
    try {
      setError(null); setReceipt('')
      await service.remove(selected.automationId, selected.version)
      applySelection(null)
      setReceipt(t('定时任务已删除，运行记录和对话已保留'))
      await load()
    } catch (failure) {
      setError(describe(failure))
    } finally {
      setBusy(false)
    }
  }

  const pickDirectory = async () => {
    try {
      const picked: WorkspaceSelection | null = await environment.selectWorkspaceDirectory()
      if (picked) setDraft(current => ({ ...current, projectRef: { kind: 'directory', path: picked.projectPath } }))
    } catch (failure) {
      setError(describe(failure))
    }
  }

  const missingCopy: Record<string, string> = {
    name: '请填写任务名称',
    prompt: '请填写任务内容',
    member: '请选择可用的助手',
    directory: '请选择工作目录',
    time: '请选择时间',
    date: '请选择日期',
    day: '请选择每月第几日',
    weekday: '请选择星期',
    cron: CRON_PROBLEM
  }

  const built = definitionFrom(draft, channels)
  const missingField = 'missing' in built ? built.missing : members.some(member => member.agentId === draft.memberId) ? null : 'member'
  const rows = page?.automations ?? []
  const active = selected
  const minuteValue = (() => {
    const raw = /^\d{2}:(.*)$/.exec(draft.at)?.[1] ?? ''
    return /^\d{1,2}$/.test(raw) ? String(Number(raw)) : raw
  })()
  const setMinute = (raw: string) => setDraft(current => {
    const hour = /^([01]\d|2[0-3]):/.exec(current.at)?.[1] ?? '09'
    const minute = /^\d{1,2}$/.test(raw) ? raw.padStart(2, '0') : raw
    return { ...current, at: `${hour}:${minute}` }
  })

  return <section className="ln-automation-workspace" aria-label={t('定时任务')}>
    <header className="ln-automation-header">
      <div><h1>{t('定时任务')}</h1><p>{t('让助手按时完成任务')}</p></div>
      <button type="button" className="ln-automation-primary ln-action is-primary" disabled={busy} onClick={() => choose(null)}>{t('新建定时任务')}</button>
    </header>
    {error && <div className="ln-automation-error" role="alert">
      <span>{error}</span>
      <button type="button" disabled={busy || loading} className="ln-text-action" onClick={() => { setError(null); if (active) void reloadSelected(); void load() }}>{t('重新载入')}</button>
      <IconButton icon="close" label={t('关闭提示')} onClick={() => setError(null)}/>
    </div>}
    <div className="ln-automation-body">
      <aside className="ln-automation-list" aria-label={t('定时任务列表')}>
        <form className="ln-automation-search" role="search" onSubmit={event => { event.preventDefault(); setAppliedQuery(query.trim()) }}>
          <Icon name="search" size={15}/>
          <input type="search" disabled={busy} value={query} placeholder={t('搜索定时任务')} aria-label={t('搜索定时任务')} onChange={event => setQuery(event.target.value)}/>
        </form>
        <label className="ln-automation-filter">{t('筛选定时任务')}
          <select disabled={busy} value={status} onChange={event => setStatus(event.target.value as AutomationStatusFilter)}>
            <option value="all">{t('全部')}</option>
            <option value="enabled">{t('已启用')}</option>
            <option value="closed">{t('已停用')}</option>
          </select>
        </label>
        {loading && <div className="ln-loading" role="status">{t('正在加载任务…')}</div>}
        {!loading && page && rows.length === 0 && <div className="ln-automation-empty">{appliedQuery || status !== 'all'
          ? t('没有匹配的定时任务')
          : t('还没有定时任务')}</div>}
        {rows.map(view => <button type="button" key={view.automationId}
          className={`ln-automation-row${active?.automationId === view.automationId ? ' is-selected' : ''}`}
          aria-current={active?.automationId === view.automationId ? 'page' : undefined}
          disabled={busy} onClick={() => choose(view)}>
          <span className="ln-automation-row-head"><strong>{view.name || t('未命名')}</strong><em>{view.enabled ? t('已启用') : t('已停用')}</em></span>
          <span className="ln-automation-row-meta">{scheduleSummary(view.schedule)}</span>
          <span className="ln-automation-row-meta">{view.nextRunAt ? `${t('下次')} ${new Date(view.nextRunAt).toLocaleString()}` : t('尚未运行')}</span>
        </button>)}
        {page?.nextCursor && <button type="button" className="ln-text-action" disabled={loading || busy} onClick={() => { void load(page.nextCursor!) }}>{t('查看更多')}</button>}
      </aside>
      <div className="ln-automation-detail">
        <h2>{active ? t('定时任务详情') : t('新建定时任务')}</h2>
        <fieldset className="ln-automation-form" disabled={busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
          <label className="ln-automation-field">{t('定时任务名称')}
            <input value={draft.name} onChange={event => setDraft(current => ({ ...current, name: event.target.value }))}/>
          </label>
          <label className="ln-automation-field">{t('助手')}
            <select value={draft.memberId} onChange={event => setDraft(current => ({ ...current, memberId: event.target.value }))}>
              {!members.some(member => member.agentId === draft.memberId) && <option value={draft.memberId}>{members.length ? t('请选择可用的助手') : t('还没有可用的助手')}</option>}
              {members.map(agent => <option key={agent.agentId} value={agent.agentId}>{displayAgentName(agent)}</option>)}
            </select>
          </label>
          {!members.length && <small className="ln-automation-meta">{t('先在「管理助手」添加助手，再保存定时任务。')}</small>}
          <label className="ln-automation-field">{t('任务内容')}
            <textarea value={draft.prompt} placeholder={t('例如：汇总上周的项目进展')} rows={5}
              onChange={event => setDraft(current => ({ ...current, prompt: event.target.value }))}/>
          </label>
          <fieldset className="ln-automation-field"><legend>{t('工作位置')}</legend>
            <div className="ln-automation-choices">
              <button type="button" aria-pressed={draft.projectRef.kind === 'quick_chat'}
                onClick={() => setDraft(current => ({ ...current, projectRef: { kind: 'quick_chat' } }))}>{t('使用快速对话')}</button>
              <button type="button" aria-pressed={draft.projectRef.kind === 'directory'} onClick={() => { void pickDirectory() }}>
                {draft.projectRef.kind === 'directory' ? draft.projectRef.path : t('选择工作目录…')}
              </button>
            </div>
            {draft.projectRef.kind === 'quick_chat' && <small>{t('快速对话不需要工作目录。')}</small>}
          </fieldset>
          <fieldset className="ln-automation-field"><legend>{t('运行时间')}</legend>
            <div className="ln-automation-choices">
              <select value={draft.preset} aria-label={t('重复')} onChange={event => setDraft(current => selectPreset(current, event.target.value as AutomationPreset))}>
                <option value="hourly">{t('每小时')}</option>
                <option value="daily">{t('每天')}</option>
                <option value="weekdays">{t('工作日')}</option>
                <option value="weekly">{t('每周')}</option>
                <option value="monthly">{t('每月')}</option>
                <option value="days">{t('特定周几')}</option>
                <option value="once">{t('仅一次')}</option>
                <option value="cron">{t('自定义')}</option>
                <option value="manual">{t('手动触发')}</option>
              </select>
              {draft.preset === 'hourly' && <input type="number" min={0} max={59} value={minuteValue} aria-label={t('分钟')}
                onChange={event => setMinute(event.target.value)}/>}
              {draft.preset === 'weekly' && <select value={draft.weekday} aria-label={t('星期')}
                onChange={event => setDraft(current => ({ ...current, weekday: event.target.value as AutomationDraft['weekday'] }))}>
                {AUTOMATION_WEEKDAYS.map(weekday => <option key={weekday} value={weekday}>{t({ monday: '周一', tuesday: '周二', wednesday: '周三', thursday: '周四', friday: '周五', saturday: '周六', sunday: '周日' }[weekday])}</option>)}
              </select>}
              {draft.preset === 'monthly' && <select value={draft.dayOfMonth} aria-label={t('每月第几日')}
                onChange={event => setDraft(current => ({ ...current, dayOfMonth: event.target.value }))}>
                {Array.from({ length: 31 }, (_, index) => String(index + 1)).map(day => <option key={day} value={day}>{day}</option>)}
              </select>}
              {draft.preset === 'days' && AUTOMATION_WEEKDAYS.map(weekday => <button type="button" key={weekday}
                aria-pressed={draft.weekdays.includes(weekday)}
                onClick={() => setDraft(current => toggleWeekdaySelection(current, weekday))}>
                {t({ monday: '周一', tuesday: '周二', wednesday: '周三', thursday: '周四', friday: '周五', saturday: '周六', sunday: '周日' }[weekday])}
              </button>)}
              {draft.preset === 'once' && <input type="date" value={draft.date} aria-label={t('日期')}
                onChange={event => setDraft(current => ({ ...current, date: event.target.value }))}/>}
              {(draft.preset === 'daily' || draft.preset === 'weekdays' || draft.preset === 'weekly' || draft.preset === 'monthly' || draft.preset === 'days' || draft.preset === 'once') && <input type="time" value={draft.at} aria-label={t('时间')}
                onChange={event => setDraft(current => ({ ...current, at: event.target.value }))}/>}
              {draft.preset === 'cron' && <input value={draft.cron} aria-label={t('5 段 Cron 表达式')}
                onChange={event => setDraft(current => ({ ...current, cron: event.target.value }))}/>}
            </div>
            {draft.preset === 'cron' && <small>{t('分钟 · 小时 · 日期 · 月份 · 星期')}</small>}
            <NextRunsPreview draft={draft} service={service} paused={selected?.enabled === false}/>
          </fieldset>
          <fieldset className="ln-automation-field"><legend>{t('通知方式')}</legend>
            {selected
              ? <p className="ln-automation-meta">{channels.length ? channels.map(channelLabel).join('、') : t('无')}</p>
              : <div className="ln-automation-choices">
                {CHANNELS.map(channel => <label key={channel} className="ln-automation-channel">
                  <input type="checkbox" checked={channels.includes(channel)} onChange={() => setChannels(current => toggleNotifyChannel(current, channel))}/>
                  <span>{channelLabel(channel)}</span>
                </label>)}
              </div>}
            <small>{t('通知会发到你和机器人的私聊。发送失败时只重发通知，不会重复执行任务。')}</small>
          </fieldset>
        </fieldset>
        {missing && missingField && <p className="ln-automation-missing" role="alert">{t(missingCopy[missingField] ?? '操作未完成')}</p>}
        {receipt && <p className="ln-automation-meta" role="status">{receipt}</p>}
        {active && <p className="ln-automation-meta">
          {active.lastRun ? `${t(RUN_STATUS[active.lastRun.status])} · ${new Date(active.lastRun.scheduledFor).toLocaleString()}` : t('尚未运行')}
          {active.nextRunAt && ` · ${t('下次')} ${new Date(active.nextRunAt).toLocaleString()}`}
        </p>}
        <div className="ln-automation-actions">
          <button type="button" className="ln-automation-primary ln-action is-primary" disabled={busy} onClick={() => { void save() }}>{busy ? t('处理中…') : t('保存')}</button>
          {active && <button type="button" className="ln-action" disabled={busy || dirty} onClick={() => { void runOnce() }}>{t('运行一次')}</button>}
          {active && <button type="button" className="ln-text-action" disabled={busy || dirty} onClick={() => { void setEnabled(!active.enabled) }}>{active.enabled ? t('停用') : t('启用')}</button>}
          {active && active.enabled && <button type="button" className="ln-text-action" disabled={busy || dirty} onClick={() => { void closeAutomation() }}>{t('关闭')}</button>}
        </div>
        {active && dirty && <small className="ln-automation-meta">{t('先保存当前修改，再运行或更改任务状态。')}</small>}
        {active && <div className="ln-automation-actions">
          {confirmDelete ? <>
            <span className="ln-automation-meta">{t('只删除定时任务，保留运行记录和对话')}</span>
            <button type="button" className="ln-text-action" onClick={() => setConfirmDelete(false)}>{t('取消')}</button>
            <button type="button" className="ln-action is-danger" disabled={busy} onClick={() => { void removeAutomation() }}>{t('确认删除')}</button>
          </> : <button type="button" className="ln-action is-danger" disabled={busy}
            title={t('只删除定时任务，保留运行记录和对话')} onClick={() => setConfirmDelete(true)}>{t('删除')}</button>}
        </div>}
        {runNotice && <p className="ln-automation-run-notice" data-run-status={runNotice.status} role="status">{runNotice.text}</p>}
        {pendingSelection && <UnsavedNotice theme={theme}
          onKeep={() => setPendingSelection(null)}
          onDiscard={() => { const target = pendingSelection.view; setPendingSelection(null); applySelection(target) }}/>}
        {active && <div className="ln-automation-runs">
          <h3>{t('运行记录')}</h3>
          {loadingRuns && <p className="ln-automation-meta" role="status">{t('正在读取运行记录…')}</p>}
          {!loadingRuns && !error && runs.length === 0 && <p className="ln-automation-meta">{t('尚未运行')}</p>}
          {runs.map(run => <div className="ln-automation-run" data-run-status={run.status} key={run.runId}>
            <span className={`ln-automation-run-state is-${run.status}`}>{t(RUN_STATUS[run.status])}</span>
            <span className="ln-automation-row-meta">{new Date(run.scheduledFor).toLocaleString()}</span>
            {run.reason && <span className="ln-automation-row-meta">{run.reason}</span>}
            {run.threadId && <button type="button" className="ln-text-action" onClick={() => onOpenThread(run.threadId!)}>{t('打开')}</button>}
          </div>)}
          {runCursor && <button type="button" className="ln-text-action" disabled={loadingRuns || busy} onClick={() => { void loadRuns(active.automationId, runCursor) }}>{t('查看更多')}</button>}
        </div>}
      </div>
    </div>
  </section>
}
