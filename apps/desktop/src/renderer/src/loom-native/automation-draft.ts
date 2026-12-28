/**
 * 定时任务编辑器的草稿与保存判定。
 *
 * Ported from Mikka `components/automations/automation-draft.ts` and
 * `automation-summary.ts`, commit a7d2d4c8932a09993ccf1daa88065df73b000746.
 * Copyright (c) 2026 Aspectly Labs and Mikka contributors, MIT.
 * LOOM's schedule discriminants, project references and versioned writes are
 * its own; no Mikka bot, machine, event-trigger or webhook field is kept.
 *
 * Visual schedule presets live in `automation-presets.ts`; manual and raw
 * custom Cron stay separate and custom expressions round-trip unchanged.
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
import {
  AUTOMATION_WEEKDAYS,
  CRON_PROBLEM,
  buildVisualCron,
  cronProblem,
  isAutomationWeekday,
  isVisualCronPreset,
  isWallDate,
  isWallTime,
  presetCoreKind,
  presetRuleSummary,
  visualFromCron,
  weekdayShortLabel,
  type AutomationPreset
} from './automation-presets'

export {
  AUTOMATION_WEEKDAYS,
  CRON_PROBLEM,
  cronProblem,
  isWallDate,
  isWallTime,
  presetRuleSummary,
  visualFromCron
}
export type { AutomationPreset }

/** One editor field per schedule discriminant; unused fields keep their default. */
export type AutomationDraft = {
  name: string
  prompt: string
  memberId: string
  projectRef: AutomationProjectRef
  scheduleKind: AutomationSchedule['kind']
  /** Visual selector; the Core schedule kind is kept in sync by `selectPreset`. */
  preset: AutomationPreset
  /** `HH:mm` for every time-bearing preset; hourly uses its minute field. */
  at: string
  weekday: AutomationWeekday
  /** Selected days for the specific-weekday preset; never saved empty. */
  weekdays: AutomationWeekday[]
  /** `1`–`31` for the monthly preset. */
  dayOfMonth: string
  /** `YYYY-MM-DD` for once. */
  date: string
  cron: string
}

export function emptyDraft(memberId = ''): AutomationDraft {
  return {
    name: '',
    prompt: '',
    memberId,
    projectRef: { kind: 'quick_chat' },
    scheduleKind: 'daily',
    preset: 'daily',
    at: '09:00',
    weekday: 'monday',
    weekdays: ['monday'],
    dayOfMonth: '1',
    date: '',
    cron: '0 9 * * 1-5'
  }
}

export function draftFrom(view: AutomationView): AutomationDraft {
  const draft = emptyDraft()
  const schedule = view.schedule
  const base = {
    ...draft,
    name: view.name,
    prompt: view.prompt,
    memberId: view.memberId,
    projectRef: view.projectRef,
    scheduleKind: schedule.kind
  }
  if (schedule.kind === 'cron') {
    const parsed = visualFromCron(schedule.expression)
    if (parsed) {
      return {
        ...base,
        preset: parsed.preset,
        at: parsed.at,
        weekday: parsed.weekday ?? draft.weekday,
        weekdays: parsed.weekdays ?? draft.weekdays,
        dayOfMonth: parsed.dayOfMonth ?? draft.dayOfMonth,
        cron: schedule.expression
      }
    }
    return { ...base, preset: 'cron', cron: schedule.expression }
  }
  return {
    ...base,
    preset: schedule.kind,
    at: 'at' in schedule ? schedule.at : draft.at,
    weekday: schedule.kind === 'weekly' ? schedule.weekday : draft.weekday,
    date: schedule.kind === 'once' ? schedule.date : draft.date
  }
}

/** Switch the visual preset while keeping the Core schedule kind consistent. */
export function selectPreset(draft: AutomationDraft, preset: AutomationPreset): AutomationDraft {
  return { ...draft, preset, scheduleKind: presetCoreKind(preset) }
}

/** Toggle one specific weekday without ever leaving the selection empty. */
export function toggleWeekdaySelection(draft: AutomationDraft, weekday: AutomationWeekday): AutomationDraft {
  if (!isAutomationWeekday(weekday)) return draft
  if (draft.weekdays.includes(weekday)) {
    if (draft.weekdays.length <= 1) return draft
    return { ...draft, weekdays: draft.weekdays.filter(item => item !== weekday) }
  }
  return {
    ...draft,
    weekdays: AUTOMATION_WEEKDAYS.filter(item => item === weekday || draft.weekdays.includes(item))
  }
}

/** The schedule the draft describes, or the field that keeps it from saving. */
export function scheduleFromDraft(draft: AutomationDraft): { schedule: AutomationSchedule } | { missing: string } {
  if (draft.scheduleKind === 'manual') return { schedule: { kind: 'manual' } }
  if (draft.scheduleKind === 'once') {
    if (!isWallTime(draft.at)) return { missing: 'time' }
    if (!isWallDate(draft.date)) return { missing: 'date' }
    return { schedule: { kind: 'once', date: draft.date, at: draft.at } }
  }
  if (draft.scheduleKind === 'weekly') {
    if (!isAutomationWeekday(draft.weekday)) return { missing: 'weekday' }
    if (!isWallTime(draft.at)) return { missing: 'time' }
    return { schedule: { kind: 'weekly', weekday: draft.weekday, at: draft.at } }
  }
  if (draft.scheduleKind === 'weekdays') {
    if (!isWallTime(draft.at)) return { missing: 'time' }
    return { schedule: { kind: 'weekdays', at: draft.at } }
  }
  if (draft.scheduleKind === 'daily') {
    if (!isWallTime(draft.at)) return { missing: 'time' }
    return { schedule: { kind: 'daily', at: draft.at } }
  }
  if (isVisualCronPreset(draft.preset)) {
    const built = buildVisualCron(draft)
    if ('missing' in built) return { missing: built.missing }
    return { schedule: { kind: 'cron', expression: built.expression } }
  }
  if (cronProblem(draft.cron) !== null) return { missing: 'cron' }
  return { schedule: { kind: 'cron', expression: draft.cron.trim() } }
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

/** 「工作日 9:00」: one line for a schedule, in the automation's own terms. */
export function scheduleSummary(schedule: AutomationSchedule): string {
  switch (schedule.kind) {
    case 'manual': return uiAttribute('手动触发')
    case 'daily': return uiAttribute('每天 {0}', schedule.at)
    case 'weekdays': return uiAttribute('工作日 {0}', schedule.at)
    case 'weekly': return uiAttribute('每{0} {1}', weekdayShortLabel(schedule.weekday), schedule.at)
    case 'once': return `${schedule.date} ${schedule.at}`
    case 'cron': {
      const parsed = visualFromCron(schedule.expression)
      if (!parsed) return `${uiAttribute('自定义')} · ${schedule.expression}`
      return presetRuleSummary({
        preset: parsed.preset,
        at: parsed.at,
        weekday: parsed.weekday ?? 'monday',
        weekdays: parsed.weekdays ?? ['monday'],
        dayOfMonth: parsed.dayOfMonth ?? '1',
        date: '',
        cron: schedule.expression
      })
    }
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
