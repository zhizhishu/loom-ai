import { describe, expect, it } from 'vitest'
import type { AutomationWeekday } from '@contracts'
import {
  AUTOMATION_PRESET_ORDER,
  buildVisualCron,
  cronProblem,
  isWallDate,
  isWallTime,
  normalizeWeekdays,
  parseDayOfMonth,
  presetCoreKind,
  presetRuleSummary,
  visualFromCron,
  type VisualCronInput
} from './automation-presets'

const base: Omit<VisualCronInput, 'preset'> = {
  at: '09:30',
  weekday: 'friday',
  weekdays: ['monday', 'wednesday', 'friday'],
  dayOfMonth: '15'
}

describe('visual automation presets stay inside the existing schedule contract', () => {
  it('maps nine choices to the seven visual presets plus raw custom and manual', () => {
    expect([...AUTOMATION_PRESET_ORDER]).toEqual([
      'hourly', 'daily', 'weekdays', 'weekly', 'monthly', 'days', 'once', 'cron', 'manual'
    ])
    expect(presetCoreKind('hourly')).toBe('cron')
    expect(presetCoreKind('daily')).toBe('daily')
    expect(presetCoreKind('weekdays')).toBe('weekdays')
    expect(presetCoreKind('weekly')).toBe('weekly')
    expect(presetCoreKind('monthly')).toBe('cron')
    expect(presetCoreKind('days')).toBe('cron')
    expect(presetCoreKind('once')).toBe('once')
    expect(presetCoreKind('cron')).toBe('cron')
    expect(presetCoreKind('manual')).toBe('manual')
  })

  it('builds canonical five-field Cron for hourly, monthly and specific weekdays', () => {
    expect(buildVisualCron({ ...base, preset: 'hourly' })).toEqual({ expression: '30 * * * *' })
    expect(buildVisualCron({ ...base, preset: 'daily' })).toEqual({ expression: '30 9 * * *' })
    expect(buildVisualCron({ ...base, preset: 'weekdays' })).toEqual({ expression: '30 9 * * 1-5' })
    expect(buildVisualCron({ ...base, preset: 'weekly' })).toEqual({ expression: '30 9 * * 5' })
    expect(buildVisualCron({ ...base, preset: 'monthly' })).toEqual({ expression: '30 9 15 * *' })
    expect(buildVisualCron({ ...base, preset: 'days' })).toEqual({ expression: '30 9 * * 1,3,5' })
    expect(buildVisualCron({ ...base, preset: 'weekly', weekday: 'sunday' })).toEqual({ expression: '30 9 * * 0' })
    expect(buildVisualCron({ ...base, preset: 'days', weekdays: ['sunday', 'monday'] })).toEqual({ expression: '30 9 * * 0,1' })
  })

  it('accepts comma lists in the local five-field Cron check but keeps every bound', () => {
    expect(cronProblem('0 9 * * 1,3,5')).toBeNull()
    expect(cronProblem('30 * * * *')).toBeNull()
    expect(cronProblem('0 10 15 * *')).toBeNull()
    for (const invalid of [
      '0 9 * * 1,', '0 9 * * ,1', '0 9 * * 1,,3', '0 9 * * 8', '0 9 * * 1,8',
      '60 * * * *', '0 24 * * *', '0 9 32 * *', '0 9 0 * *', '0 9 * * 1-5 2027'
    ]) {
      expect(cronProblem(invalid)).not.toBeNull()
    }
  })

  it('parses only canonical visual Cron and leaves raw custom expressions alone', () => {
    expect(visualFromCron('30 * * * *')).toMatchObject({ preset: 'hourly', at: '09:30', cron: '30 * * * *' })
    expect(visualFromCron('0 10 15 * *')).toMatchObject({ preset: 'monthly', at: '10:00', dayOfMonth: '15' })
    expect(visualFromCron('0 9 * * 1,3,5')).toMatchObject({
      preset: 'days', at: '09:00', weekdays: ['monday', 'wednesday', 'friday']
    })
    for (const expression of [
      '0 9 * * 1-5', '0 9 * * *', '0 9 * * 7', '0 9 * * 1,5,3',
      '*/15 9-18 * * 1-5', '@daily', '0 9 * * 1,3,5,7', '00 9 15 * *', '0 20 28 12 *'
    ]) {
      expect(visualFromCron(expression)).toBeNull()
    }
  })

  it('rejects invalid dates, ranges, weekdays and empty selections', () => {
    expect(buildVisualCron({ ...base, preset: 'hourly', at: '24:00' })).toEqual({ missing: 'time' })
    expect(buildVisualCron({ ...base, preset: 'hourly', at: '09:60' })).toEqual({ missing: 'time' })
    expect(buildVisualCron({ ...base, preset: 'monthly', dayOfMonth: '0' })).toEqual({ missing: 'day' })
    expect(buildVisualCron({ ...base, preset: 'monthly', dayOfMonth: '32' })).toEqual({ missing: 'day' })
    expect(buildVisualCron({ ...base, preset: 'monthly', dayOfMonth: '1.5' })).toEqual({ missing: 'day' })
    expect(buildVisualCron({ ...base, preset: 'days', weekdays: [] })).toEqual({ missing: 'weekday' })
    expect(buildVisualCron({ ...base, preset: 'days', weekdays: ['funday' as AutomationWeekday] })).toEqual({ missing: 'weekday' })
    expect(buildVisualCron({ ...base, preset: 'weekly', weekday: 'funday' as AutomationWeekday })).toEqual({ missing: 'weekday' })
    expect(parseDayOfMonth('1')).toBe(1)
    expect(parseDayOfMonth('31')).toBe(31)
    expect(parseDayOfMonth('0')).toBeNull()
    expect(parseDayOfMonth('32')).toBeNull()
    expect(isWallDate('2026-02-30')).toBe(false)
    expect(isWallDate('2028-02-29')).toBe(true)
    expect(isWallTime('24:00')).toBe(false)
    expect(isWallTime('23:59')).toBe(true)
    expect(normalizeWeekdays([])).toBeNull()
    expect(normalizeWeekdays(['monday', 'monday'])).toEqual([1])
  })

  it('describes the configured rule in human terms', () => {
    const summaryInput = {
      at: '09:30',
      weekday: 'friday' as const,
      weekdays: ['monday', 'wednesday', 'friday'] as AutomationWeekday[],
      dayOfMonth: '15',
      date: '2026-12-01',
      cron: '0 9 * * 1-5'
    }
    expect(presetRuleSummary({ ...summaryInput, preset: 'hourly' })).toBe('每小时第 30 分')
    expect(presetRuleSummary({ ...summaryInput, preset: 'hourly', at: '09:00' })).toBe('每小时')
    expect(presetRuleSummary({ ...summaryInput, preset: 'daily' })).toBe('每天 09:30')
    expect(presetRuleSummary({ ...summaryInput, preset: 'weekdays' })).toBe('工作日 09:30')
    expect(presetRuleSummary({ ...summaryInput, preset: 'weekly' })).toBe('每周五 09:30')
    expect(presetRuleSummary({ ...summaryInput, preset: 'monthly' })).toBe('每月 15 日 09:30')
    expect(presetRuleSummary({ ...summaryInput, preset: 'days' })).toBe('每周一、周三、周五 09:30')
    expect(presetRuleSummary({ ...summaryInput, preset: 'once' })).toBe('2026-12-01 09:30')
    expect(presetRuleSummary({ ...summaryInput, preset: 'cron' })).toBe('自定义 · 0 9 * * 1-5')
    expect(presetRuleSummary({ ...summaryInput, preset: 'manual' })).toBe('手动触发')
    expect(presetRuleSummary({ ...summaryInput, preset: 'monthly', dayOfMonth: '32' })).toBe('请选择每月第几日')
    expect(presetRuleSummary({ ...summaryInput, preset: 'days', weekdays: [] })).toBe('请选择星期')
    expect(presetRuleSummary({ ...summaryInput, preset: 'once', date: '2026-02-30' })).toBe('请选择日期')
  })
})
