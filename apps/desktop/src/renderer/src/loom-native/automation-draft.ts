/**
 * 定时任务编辑器的草稿与保存判定。
 *
 * Ported from Mikka `components/automations/automation-draft.ts` and
 * `automation-summary.ts`, commit a7d2d4c8932a09993ccf1daa88065df73b000746.
 * Copyright (c) 2026 Aspectly Labs and Mikka contributors, MIT.
 * LOOM's schedule discriminants, project references and versioned writes are
 * its own; no Mikka bot, machine, event-trigger or webhook field is kept.
 */
import type {
  AutomationNotifyChannel,
  AutomationProjectRef,
  AutomationSchedule,
  AutomationView,
  AutomationWeekday,
  CreateAutomationCommand
} from '@contracts'
import { uiAttribute } from '../interface-language'

/** One editor field per schedule discriminant; unused fields keep their default. */
export type AutomationDraft = {
  name: string
  prompt: string
  memberId: string
  projectRef: AutomationProjectRef
  scheduleKind: AutomationSchedule['kind']
  /** `HH:mm` for daily, weekdays, weekly and once. */
  at: string
  weekday: AutomationWeekday
  /** `YYYY-MM-DD` for once. */
  date: string
  cron: string
}

export const AUTOMATION_WEEKDAYS: readonly AutomationWeekday[] = [
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'
]

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

/** `HH:mm`, 00:00–23:59, both fields padded. */
export function isWallTime(at: string): boolean {
  return CLOCK.test(at)
}

/** A `YYYY-MM-DD` day that really exists: 2026-02-30 is not a date the clocks skip. */
export function isWallDate(date: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!DATE.test(date) || !match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const probe = new Date(Date.UTC(year, month - 1, day))
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day
}

interface CronBound { min: number; max: number }

/** Five cron fields in contract order; 0 and 7 are both Sunday. */
const CRON_BOUNDS: readonly CronBound[] = [
  { min: 0, max: 59 }, { min: 0, max: 23 }, { min: 1, max: 31 }, { min: 1, max: 12 }, { min: 0, max: 7 }
]

export const CRON_PROBLEM = '运行时间写法无效，请填写五段（分 时 日 月 周），各段在取值范围内。'

function cronTermValid(term: string, bound: CronBound): boolean {
  const [body, step, ...rest] = term.split('/')
  if (rest.length > 0 || body === undefined || body === '') return false
  if (step !== undefined && (!/^\d+$/.test(step) || Number(step) < 1)) return false
  if (body === '*') return true
  const [from, to, ...more] = body.split('-')
  if (more.length > 0 || from === undefined || !/^\d+$/.test(from)) return false
  if (to !== undefined && !/^\d+$/.test(to)) return false
  const low = Number(from)
  const high = to === undefined ? low : Number(to)
  return low >= bound.min && high <= bound.max && high >= low
}

/** Local check of a five-field cron; null means the shape and every field range hold. Core still decides. */
export function cronProblem(expression: string): string | null {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) return uiAttribute(CRON_PROBLEM)
  return fields.every((field, index) => cronTermValid(field, CRON_BOUNDS[index]!)) ? null : uiAttribute(CRON_PROBLEM)
}

export function emptyDraft(memberId = ''): AutomationDraft {
  return {
    name: '',
    prompt: '',
    memberId,
    projectRef: { kind: 'quick_chat' },
    scheduleKind: 'daily',
    at: '09:00',
    weekday: 'monday',
    date: '',
    cron: '0 9 * * 1-5'
  }
}

export function draftFrom(view: AutomationView): AutomationDraft {
  const draft = emptyDraft()
  const schedule = view.schedule
  return {
    ...draft,
    name: view.name,
    prompt: view.prompt,
    memberId: view.memberId,
    projectRef: view.projectRef,
    scheduleKind: schedule.kind,
    at: 'at' in schedule ? schedule.at : draft.at,
    weekday: schedule.kind === 'weekly' ? schedule.weekday : draft.weekday,
    date: schedule.kind === 'once' ? schedule.date : draft.date,
    cron: schedule.kind === 'cron' ? schedule.expression : draft.cron
  }
}

/** The schedule the draft describes, or the field that keeps it from saving. */
export function scheduleFromDraft(draft: AutomationDraft): { schedule: AutomationSchedule } | { missing: string } {
  if (draft.scheduleKind === 'manual') return { schedule: { kind: 'manual' } }
  if (draft.scheduleKind === 'cron') {
    if (cronProblem(draft.cron) !== null) return { missing: 'cron' }
    return { schedule: { kind: 'cron', expression: draft.cron.trim() } }
  }
  if (!isWallTime(draft.at)) return { missing: 'time' }
  if (draft.scheduleKind === 'daily') return { schedule: { kind: 'daily', at: draft.at } }
  if (draft.scheduleKind === 'weekdays') return { schedule: { kind: 'weekdays', at: draft.at } }
  if (draft.scheduleKind === 'weekly') return { schedule: { kind: 'weekly', weekday: draft.weekday, at: draft.at } }
  if (!isWallDate(draft.date)) return { missing: 'date' }
  return { schedule: { kind: 'once', date: draft.date, at: draft.at } }
}

/** Encode only the active fields for the read-only Core preview. */
export function schedulePreviewExpression(schedule: AutomationSchedule): string {
  switch (schedule.kind) {
    case 'manual': return ''
    case 'daily':
    case 'weekdays': return schedule.at
    case 'weekly': return `${schedule.weekday} ${schedule.at}`
    case 'once': return `${schedule.date}T${schedule.at}`
    case 'cron': return schedule.expression
  }
}

/** The definition to save, or the first field that keeps it from saving. */
export function definitionFrom(
  draft: AutomationDraft,
  notifyChannels: readonly AutomationNotifyChannel[] = []
): { definition: CreateAutomationCommand } | { missing: string } {
  const name = draft.name.trim()
  if (!name) return { missing: 'name' }
  if (!draft.prompt.trim()) return { missing: 'prompt' }
  if (!draft.memberId) return { missing: 'member' }
  if (draft.projectRef.kind === 'directory' && !draft.projectRef.path.trim()) return { missing: 'directory' }
  const built = scheduleFromDraft(draft)
  if ('missing' in built) return { missing: built.missing }
  return {
    definition: {
      name,
      prompt: draft.prompt.trim(),
      memberId: draft.memberId,
      projectRef: draft.projectRef,
      schedule: built.schedule,
      notifyChannels: [...notifyChannels]
    }
  }
}

const weekdayLabel = (weekday: AutomationWeekday): string => uiAttribute({
  monday: '周一', tuesday: '周二', wednesday: '周三', thursday: '周四',
  friday: '周五', saturday: '周六', sunday: '周日'
}[weekday])

/** 「工作日 9:00」: one line for a schedule, in the automation's own terms. */
export function scheduleSummary(schedule: AutomationSchedule): string {
  switch (schedule.kind) {
    case 'manual': return uiAttribute('手动触发')
    case 'daily': return uiAttribute('每天 {0}', schedule.at)
    case 'weekdays': return uiAttribute('工作日 {0}', schedule.at)
    case 'weekly': return uiAttribute('每{0} {1}', weekdayLabel(schedule.weekday), schedule.at)
    case 'once': return `${schedule.date} ${schedule.at}`
    case 'cron': return `${uiAttribute('自定义')} · ${schedule.expression}`
  }
}

/** Channels an automation may notify through; the empty list keeps notifications off. */
export function toggleNotifyChannel(
  channels: readonly AutomationNotifyChannel[],
  channel: AutomationNotifyChannel
): AutomationNotifyChannel[] {
  return channels.includes(channel)
    ? channels.filter(current => current !== channel)
    : [...channels, channel]
}
