import { describe, expect, it } from 'vitest'
import type { AutomationSchedule, AutomationView } from '@contracts'
import {
  AUTOMATION_WEEKDAYS,
  cronProblem,
  definitionFrom,
  draftFrom,
  emptyDraft,
  isWallDate,
  isWallTime,
  scheduleSummary,
  selectPreset,
  toggleWeekdaySelection
} from './automation-draft'

const view = (schedule: AutomationSchedule, patch: Partial<AutomationView> = {}): AutomationView => ({
  automationId: 'automation-1',
  version: 3,
  name: '每日简报',
  prompt: '汇总今天的进展',
  memberId: 'agent_1',
  projectRef: { kind: 'quick_chat' },
  enabled: true,
  schedule,
  notifyChannels: [],
  nextRunAt: null,
  lastRun: null,
  createdAt: '2026-10-20T00:00:00.000Z',
  updatedAt: '2026-10-20T00:00:00.000Z',
  threadNaming: { includeDate: true, includeTime: true, dateFormat: 'iso', timeFormat: '24', position: 'suffix' },
  ...patch
})

const filled = (patch: Partial<ReturnType<typeof emptyDraft>> = {}) => ({
  ...emptyDraft('agent_1'),
  name: '每日简报',
  prompt: '汇总今天的进展',
  ...patch
})

function definitionOf(draft: ReturnType<typeof emptyDraft>) {
  const result = definitionFrom(draft)
  if ('missing' in result) throw new Error(`unexpected missing: ${result.missing}`)
  return result.definition
}

describe('automation draft saves only a complete definition', () => {
  it('names the field that keeps a new draft from saving', () => {
    expect(definitionFrom(emptyDraft())).toEqual({ missing: 'name' })
    expect(definitionFrom(filled({ name: '   ' }))).toEqual({ missing: 'name' })
    expect(definitionFrom(filled({ prompt: '  ' }))).toEqual({ missing: 'prompt' })
    expect(definitionFrom(filled({ memberId: '' }))).toEqual({ missing: 'member' })
    expect(definitionFrom(filled({ projectRef: { kind: 'directory', path: '  ' } }))).toEqual({ missing: 'directory' })
  })

  it('every schedule kind round-trips through the Core contract unchanged', () => {
    const schedules: AutomationSchedule[] = [
      { kind: 'daily', at: '09:00' },
      { kind: 'weekdays', at: '08:30' },
      { kind: 'weekly', weekday: 'friday', at: '17:30' },
      { kind: 'once', date: '2026-12-01', at: '09:00' },
      { kind: 'cron', expression: '0 18 28 * *' },
      { kind: 'manual' }
    ]
    for (const schedule of schedules) {
      const draft = draftFrom(view(schedule))
      expect(draft.scheduleKind).toBe(schedule.kind)
      expect(draft.prompt).toBe('汇总今天的进展')
      expect(draft.memberId).toBe('agent_1')
      expect(definitionOf(draft).schedule).toEqual(schedule)
    }
  })

  it('a wall time outside 00:00–23:59 stops the schedules that carry one', () => {
    for (const at of ['24:00', '9:00', '09:60', '', '09:0']) {
      expect(isWallTime(at)).toBe(false)
      expect(definitionFrom(filled({ scheduleKind: 'daily', at }))).toEqual({ missing: 'time' })
      expect(definitionFrom(filled({ scheduleKind: 'weekdays', at }))).toEqual({ missing: 'time' })
      expect(definitionFrom(filled({ scheduleKind: 'weekly', weekday: 'monday', at }))).toEqual({ missing: 'time' })
      expect(definitionFrom(filled({ scheduleKind: 'once', date: '2026-12-01', at }))).toEqual({ missing: 'time' })
    }
    // 手动触发与 Cron 不看 `at`：字面时间留着不会挡住保存。
    expect(definitionOf(filled({ scheduleKind: 'manual', at: '99:99' })).schedule).toEqual({ kind: 'manual' })
  })

  it('仅一次 needs a real calendar date', () => {
    expect(isWallDate('2026-02-30')).toBe(false)
    expect(isWallDate('2026-13-01')).toBe(false)
    expect(isWallDate('2026-2-1')).toBe(false)
    expect(isWallDate('2028-02-29')).toBe(true)
    expect(definitionFrom(filled({ scheduleKind: 'once', date: '', at: '09:00' }))).toEqual({ missing: 'date' })
    expect(definitionFrom(filled({ scheduleKind: 'once', date: '2026-02-30', at: '09:00' }))).toEqual({ missing: 'date' })
  })

  it('自定义 Cron needs five fields inside their ranges', () => {
    expect(cronProblem('0 9 * * 1-5')).toBeNull()
    expect(cronProblem('*/15 9-18 * * *')).toBeNull()
    for (const expression of [
      '0 9 * *', '0 9 * * * *', '600 9 * * *', '0 25 * * *',
      '0 9 32 * *', '0 9 0 * *', '0 9 * 13 *', '*/0 9 * * *', 'a 9 * * *'
    ]) {
      expect(cronProblem(expression)).not.toBeNull()
      expect(definitionFrom(filled({ scheduleKind: 'cron', cron: expression }))).toEqual({ missing: 'cron' })
    }
    expect(definitionOf(filled({ scheduleKind: 'cron', cron: ' 30 8 * * 1 ' })).schedule)
      .toEqual({ kind: 'cron', expression: '30 8 * * 1' })
  })

  it('the run project and existing notify channels are carried into the command', () => {
    expect(definitionOf(filled({ projectRef: { kind: 'directory', path: 'C:/workspace/loom' } })).projectRef)
      .toEqual({ kind: 'directory', path: 'C:/workspace/loom' })
    expect(draftFrom(view({ kind: 'daily', at: '09:00' }, { projectRef: { kind: 'directory', path: 'C:/work' } })).projectRef)
      .toEqual({ kind: 'directory', path: 'C:/work' })
    const withChannels = definitionFrom(filled(), ['feishu'])
    expect('definition' in withChannels && withChannels.definition.notifyChannels).toEqual(['feishu'])
  })
})

describe('automation schedule summary', () => {
  it('summarizes each of the six Core schedules in one line', () => {
    expect(scheduleSummary({ kind: 'manual' })).toBe('手动触发')
    expect(scheduleSummary({ kind: 'daily', at: '09:00' })).toBe('每天 09:00')
    expect(scheduleSummary({ kind: 'weekdays', at: '18:30' })).toBe('工作日 18:30')
    expect(scheduleSummary({ kind: 'weekly', weekday: 'wednesday', at: '08:00' })).toBe('每周三 08:00')
    expect(scheduleSummary({ kind: 'once', date: '2026-02-01', at: '07:15' })).toBe('2026-02-01 07:15')
    expect(scheduleSummary({ kind: 'cron', expression: '0 9 * * 1-5' })).toBe('自定义 · 0 9 * * 1-5')
  })

  it('lists the seven weekdays in contract order', () => {
    expect([...AUTOMATION_WEEKDAYS]).toEqual([
      'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'
    ])
  })
})

describe('visual schedule presets and round trips', () => {
  const visual = (preset: Parameters<typeof selectPreset>[1], patch: Partial<ReturnType<typeof emptyDraft>> = {}) => ({
    ...selectPreset(emptyDraft('agent_1'), preset),
    name: '每日简报',
    prompt: '汇总今天的进展',
    ...patch
  })

  it('saves the seven visual presets through existing Core schedules and five-field Cron', () => {
    expect(definitionOf(visual('hourly', { at: '09:30' })).schedule).toEqual({ kind: 'cron', expression: '30 * * * *' })
    expect(definitionOf(visual('daily', { at: '09:00' })).schedule).toEqual({ kind: 'daily', at: '09:00' })
    expect(definitionOf(visual('weekdays', { at: '18:30' })).schedule).toEqual({ kind: 'weekdays', at: '18:30' })
    expect(definitionOf(visual('weekly', { weekday: 'friday', at: '17:30' })).schedule).toEqual({ kind: 'weekly', weekday: 'friday', at: '17:30' })
    expect(definitionOf(visual('monthly', { at: '10:00', dayOfMonth: '15' })).schedule).toEqual({ kind: 'cron', expression: '0 10 15 * *' })
    expect(definitionOf(visual('days', { at: '09:00', weekdays: ['monday', 'wednesday', 'friday'] })).schedule).toEqual({ kind: 'cron', expression: '0 9 * * 1,3,5' })
    expect(definitionOf(visual('once', { date: '2026-12-01', at: '09:00' })).schedule).toEqual({ kind: 'once', date: '2026-12-01', at: '09:00' })
  })

  it('preserves raw custom expressions and canonical visual Cron round trips on edit', () => {
    for (const expression of ['*/15 9-18 * * 1-5', '0 9 * * 1-5', '0 9 * * 7', '0 9 * * 1,5,3', '0 20 28 12 *']) {
      const draft = draftFrom(view({ kind: 'cron', expression }))
      expect(draft.preset).toBe('cron')
      expect(draft.cron).toBe(expression)
      expect(definitionOf(draft).schedule).toEqual({ kind: 'cron', expression })
    }
    for (const expression of ['30 * * * *', '0 10 15 * *', '0 9 * * 1,3,5']) {
      const draft = draftFrom(view({ kind: 'cron', expression }))
      expect(draft.preset).not.toBe('cron')
      expect(draft.cron).toBe(expression)
      expect(definitionOf(draft).schedule).toEqual({ kind: 'cron', expression })
    }
  })

  it('rejects invalid visual dates, ranges, weekdays and empty selections', () => {
    expect(definitionFrom(visual('hourly', { at: '24:00' }))).toEqual({ missing: 'time' })
    expect(definitionFrom(visual('monthly', { dayOfMonth: '0' }))).toEqual({ missing: 'day' })
    expect(definitionFrom(visual('monthly', { dayOfMonth: '32' }))).toEqual({ missing: 'day' })
    expect(definitionFrom(visual('monthly', { at: '09:60' }))).toEqual({ missing: 'time' })
    expect(definitionFrom(visual('days', { weekdays: [] }))).toEqual({ missing: 'weekday' })
    expect(definitionFrom(visual('days', { weekdays: ['funday' as never] }))).toEqual({ missing: 'weekday' })
    expect(definitionFrom(visual('weekly', { weekday: 'funday' as never }))).toEqual({ missing: 'weekday' })
    expect(definitionFrom(visual('once', { date: '2026-02-30', at: '09:00' }))).toEqual({ missing: 'date' })
  })

  it('keeps a weekday selected when the last specific weekday is toggled', () => {
    const single = visual('days', { weekdays: ['monday'] })
    expect(toggleWeekdaySelection(single, 'monday').weekdays).toEqual(['monday'])
    expect(toggleWeekdaySelection(single, 'wednesday').weekdays).toEqual(['monday', 'wednesday'])
    expect(toggleWeekdaySelection(toggleWeekdaySelection(single, 'wednesday'), 'monday').weekdays).toEqual(['wednesday'])
  })

  it('summarizes canonical visual Cron while keeping raw custom Cron explicit', () => {
    expect(scheduleSummary({ kind: 'cron', expression: '30 * * * *' })).toBe('每小时第 30 分')
    expect(scheduleSummary({ kind: 'cron', expression: '0 10 15 * *' })).toBe('每月 15 日 10:00')
    expect(scheduleSummary({ kind: 'cron', expression: '0 9 * * 1,3,5' })).toBe('每周一、周三、周五 09:00')
    expect(scheduleSummary({ kind: 'cron', expression: '0 9 * * 1-5' })).toBe('自定义 · 0 9 * * 1-5')
  })
})
