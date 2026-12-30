/**
 * Visual automation schedule presets over LOOM's existing schedule contract.
 *
 * Cron parsing, canonical generation and human-readable descriptions are
 * adapted from RokBot `packages/protocol/src/cron-humanize.ts` and
 * `ios/Sources/RokBotCore/RoutineScheduleFormatter.swift` (commit 018a2183).
 * Copyright (c) 2026 rokbot contributors, MIT.
 *
 * LOOM keeps its own six Core schedule kinds. Hourly, monthly and
 * specific-weekday presets are emitted as canonical five-field Cron
 * expressions that Core's croner parser accepts; manual and raw custom Cron
 * remain separate choices.
 */
import type { AutomationSchedule, AutomationWeekday } from '@contracts'
import { uiAttribute } from '../interface-language'

export const AUTOMATION_WEEKDAYS: readonly AutomationWeekday[] = [
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'
]

export type AutomationPreset =
  | 'hourly'
  | 'daily'
  | 'weekdays'
  | 'weekly'
  | 'monthly'
  | 'days'
  | 'once'
  | 'cron'
  | 'manual'

export const AUTOMATION_PRESET_ORDER: readonly AutomationPreset[] = [
  'hourly', 'daily', 'weekdays', 'weekly', 'monthly', 'days', 'once', 'cron', 'manual'
]

const VISUAL_CRON_PRESETS: readonly AutomationPreset[] = ['hourly', 'monthly', 'days']

export function isVisualCronPreset(preset: AutomationPreset): boolean {
  return VISUAL_CRON_PRESETS.includes(preset)
}

/** The existing Core schedule kind each visual selector writes. */
export function presetCoreKind(preset: AutomationPreset): AutomationSchedule['kind'] {
  switch (preset) {
    case 'daily': return 'daily'
    case 'weekdays': return 'weekdays'
    case 'weekly': return 'weekly'
    case 'once': return 'once'
    case 'manual': return 'manual'
    case 'hourly':
    case 'monthly':
    case 'days':
    case 'cron':
      return 'cron'
  }
}

const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

/** `HH:mm`, 00:00–23:59, both fields padded. */
export function isWallTime(at: string): boolean {
  return CLOCK.test(at)
}

export function parseWallTime(at: string): { hour: number; minute: number } | null {
  const match = CLOCK.exec(at)
  if (!match) return null
  return { hour: Number(match[1]), minute: Number(match[2]) }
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

export function isAutomationWeekday(value: unknown): value is AutomationWeekday {
  return typeof value === 'string' && (AUTOMATION_WEEKDAYS as readonly string[]).includes(value)
}

export function parseDayOfMonth(value: string): number | null {
  if (!/^\d{1,2}$/.test(value)) return null
  const day = Number(value)
  return day >= 1 && day <= 31 ? day : null
}

const WEEKDAY_CRON: Record<AutomationWeekday, number> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6
}

/** Canonical Cron day numbers, de-duplicated and ascending; null for an empty or invalid selection. */
export function normalizeWeekdays(weekdays: readonly AutomationWeekday[]): number[] | null {
  if (!Array.isArray(weekdays) || weekdays.length === 0) return null
  const days = new Set<number>()
  for (const weekday of weekdays) {
    if (!isAutomationWeekday(weekday)) return null
    days.add(WEEKDAY_CRON[weekday])
  }
  return days.size > 0 ? [...days].sort((a, b) => a - b) : null
}

export function weekdayShortLabel(weekday: AutomationWeekday): string {
  return uiAttribute({
    monday: '周一', tuesday: '周二', wednesday: '周三', thursday: '周四',
    friday: '周五', saturday: '周六', sunday: '周日'
  }[weekday])
}

export type VisualCronInput = {
  preset: AutomationPreset
  at: string
  weekday: AutomationWeekday
  weekdays: readonly AutomationWeekday[]
  dayOfMonth: string
}

export type VisualCronResult =
  | { expression: string }
  | { missing: 'time' | 'day' | 'weekday' | 'cron' }

/** Build the canonical five-field Cron expression for a visual preset. */
export function buildVisualCron(input: VisualCronInput): VisualCronResult {
  if (input.preset === 'hourly') {
    const time = parseWallTime(input.at)
    if (!time) return { missing: 'time' }
    return { expression: `${time.minute} * * * *` }
  }
  if (input.preset !== 'daily' && input.preset !== 'weekdays' && input.preset !== 'weekly' && input.preset !== 'monthly' && input.preset !== 'days') {
    return { missing: 'cron' }
  }
  const time = parseWallTime(input.at)
  if (!time) return { missing: 'time' }
  if (input.preset === 'daily') return { expression: `${time.minute} ${time.hour} * * *` }
  if (input.preset === 'weekdays') return { expression: `${time.minute} ${time.hour} * * 1-5` }
  if (input.preset === 'weekly') {
    if (!isAutomationWeekday(input.weekday)) return { missing: 'weekday' }
    return { expression: `${time.minute} ${time.hour} * * ${WEEKDAY_CRON[input.weekday]}` }
  }
  if (input.preset === 'monthly') {
    const day = parseDayOfMonth(input.dayOfMonth)
    if (day === null) return { missing: 'day' }
    return { expression: `${time.minute} ${time.hour} ${day} * *` }
  }
  const days = normalizeWeekdays(input.weekdays)
  if (days === null) return { missing: 'weekday' }
  return { expression: `${time.minute} ${time.hour} * * ${days.join(',')}` }
}

export type ParsedVisualCron = {
  preset: 'hourly' | 'monthly' | 'days'
  at: string
  weekday?: AutomationWeekday
  weekdays?: AutomationWeekday[]
  dayOfMonth?: string
  cron: string
}

/** Parse only canonical visual Cron expressions; everything else stays raw custom. */
export function visualFromCron(expression: string): ParsedVisualCron | null {
  const raw = expression.trim()
  const fields = raw.split(/\s+/)
  if (fields.length !== 5) return null
  const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields as [string, string, string, string, string]
  if (!/^\d{1,2}$/.test(minuteRaw)) return null
  const minute = Number(minuteRaw)
  if (minute < 0 || minute > 59) return null

  if (hourRaw === '*' && domRaw === '*' && monthRaw === '*' && dowRaw === '*') {
    const at = `09:${String(minute).padStart(2, '0')}`
    const built = buildVisualCron({ preset: 'hourly', at, weekday: 'monday', weekdays: ['monday'], dayOfMonth: '1' })
    return 'expression' in built && built.expression === raw ? { preset: 'hourly', at, cron: raw } : null
  }
  if (!/^\d{1,2}$/.test(hourRaw)) return null
  const hour = Number(hourRaw)
  if (hour < 0 || hour > 23) return null
  const at = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`

  if (domRaw === '*' && monthRaw === '*' && dowRaw === '*') {
    // A saved Cron daily schedule stays raw custom; Core has its own daily kind.
    return null
  }
  if (domRaw !== '*' && monthRaw === '*' && dowRaw === '*') {
    if (!/^\d{1,2}$/.test(domRaw)) return null
    const day = Number(domRaw)
    if (day < 1 || day > 31) return null
    const built = buildVisualCron({ preset: 'monthly', at, weekday: 'monday', weekdays: ['monday'], dayOfMonth: String(day) })
    if (!('expression' in built) || built.expression !== raw) return null
    return { preset: 'monthly', at, dayOfMonth: String(day), cron: raw }
  }
  if (domRaw === '*' && monthRaw === '*' && dowRaw !== '*') {
    if (!/^\d(?:,\d)*$/.test(dowRaw)) return null
    const values = dowRaw.split(',').map(Number)
    if (values.some(value => !Number.isInteger(value) || value < 0 || value > 6)) return null
    const unique = new Set(values)
    if (unique.size !== values.length) return null
    const weekdays = AUTOMATION_WEEKDAYS.filter(weekday => unique.has(WEEKDAY_CRON[weekday]))
    const built = buildVisualCron({ preset: 'days', at, weekday: 'monday', weekdays, dayOfMonth: '1' })
    if (!('expression' in built) || built.expression !== raw) return null
    return { preset: 'days', at, weekdays, cron: raw }
  }
  return null
}

interface CronBound { min: number; max: number }

/** Five cron fields in contract order; 0 and 7 are both Sunday. */
const CRON_BOUNDS: readonly CronBound[] = [
  { min: 0, max: 59 }, { min: 0, max: 23 }, { min: 1, max: 31 }, { min: 1, max: 12 }, { min: 0, max: 7 }
]

export const CRON_PROBLEM = '运行时间写法无效，请填写五段（分 时 日 月 周），各段在取值范围内。'

function cronTermValid(term: string, bound: CronBound): boolean {
  const parts = term.split(',')
  if (parts.length === 0) return false
  return parts.every(part => {
    if (part === '') return false
    const [body, step, ...rest] = part.split('/')
    if (rest.length > 0 || body === undefined || body === '') return false
    if (step !== undefined && (!/^\d+$/.test(step) || Number(step) < 1)) return false
    if (body === '*') return true
    const [from, to, ...more] = body.split('-')
    if (more.length > 0 || from === undefined || !/^\d+$/.test(from)) return false
    if (to !== undefined && !/^\d+$/.test(to)) return false
    const low = Number(from)
    const high = to === undefined ? low : Number(to)
    return low >= bound.min && high <= bound.max && high >= low
  })
}

/** Local check of a five-field cron; null means the shape and every field range hold. Core still decides. */
export function cronProblem(expression: string): string | null {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) return uiAttribute(CRON_PROBLEM)
  return fields.every((field, index) => cronTermValid(field, CRON_BOUNDS[index]!)) ? null : uiAttribute(CRON_PROBLEM)
}

export type PresetRuleInput = {
  preset: AutomationPreset
  at: string
  weekday: AutomationWeekday
  weekdays: readonly AutomationWeekday[]
  dayOfMonth: string
  date: string
  cron: string
}

/** Human-readable rule for the editor; never used to predict Core's next run time. */
export function presetRuleSummary(input: PresetRuleInput): string {
  switch (input.preset) {
    case 'hourly': {
      const time = parseWallTime(input.at)
      if (!time) return uiAttribute('请选择时间')
      return time.minute === 0
        ? uiAttribute('每小时')
        : uiAttribute('每小时第 {0} 分', String(time.minute).padStart(2, '0'))
    }
    case 'daily': return uiAttribute('每天 {0}', input.at)
    case 'weekdays': return uiAttribute('工作日 {0}', input.at)
    case 'weekly': return uiAttribute('每{0} {1}', weekdayShortLabel(input.weekday), input.at)
    case 'monthly': {
      const day = parseDayOfMonth(input.dayOfMonth)
      return day === null ? uiAttribute('请选择每月第几日') : uiAttribute('每月 {0} 日 {1}', day, input.at)
    }
    case 'days': {
      const selected = AUTOMATION_WEEKDAYS.filter(weekday => input.weekdays.includes(weekday))
      if (!selected.length) return uiAttribute('请选择星期')
      const labels = selected.map(weekdayShortLabel).join('、')
      return uiAttribute('每{0} {1}', labels, input.at)
    }
    case 'once': return isWallDate(input.date) ? `${input.date} ${input.at}` : uiAttribute('请选择日期')
    case 'cron': return `${uiAttribute('自定义')} · ${input.cron}`
    case 'manual': return uiAttribute('手动触发')
  }
}
