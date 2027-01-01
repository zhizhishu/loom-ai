// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutomationRunSummary, AutomationSchedulePreview, AutomationView, StoredCommandResult } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import type { AgentProfile } from './types'
import { AutomationWorkspace, type AutomationRunLaunch } from './AutomationWorkspace'
import {
  definitionFrom,
  draftFrom,
  scheduleSummary
} from './automation-draft'

/**
 * Integration coverage for the 定时任务 workspace ported from Mikka
 * `components/automations/automations-page.tsx` + `automation-editor.tsx` (MIT).
 */

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const AGENTS = [
  { agentId: 'agent_1', displayName: '小满', presence: 'active' },
  { agentId: 'agent_2', displayName: '阿岚', presence: 'active' }
] as unknown as readonly AgentProfile[]

const THREAD_NAMING = {
  includeDate: true,
  includeTime: false,
  dateFormat: 'iso',
  timeFormat: '24',
  position: 'prefix'
} as const

function view(over: Partial<AutomationView> = {}): AutomationView {
  return {
    automationId: 'atm_1',
    version: 3,
    name: '每日简报',
    prompt: '汇总今天的进展',
    enabled: true,
    memberId: 'agent_1',
    projectRef: { kind: 'quick_chat' },
    schedule: { kind: 'daily', at: '09:00' },
    notifyChannels: ['feishu'],
    nextRunAt: '2026-02-01T01:00:00.000Z',
    lastRun: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    threadNaming: { ...THREAD_NAMING },
    ...over
  }
}

function runSummary(over: Partial<AutomationRunSummary> = {}): AutomationRunSummary {
  return {
    runId: 'run_1',
    status: 'completed',
    reason: null,
    scheduledFor: '2026-02-01T01:00:00.000Z',
    threadId: null,
    resultMessageId: null,
    notificationStatus: 'none',
    createdAt: '2026-02-01T01:00:00.000Z',
    endedAt: '2026-02-01T01:05:00.000Z',
    ...over
  }
}

function applied(payload: Record<string, unknown>, commandType = 'automations'): StoredCommandResult {
  return {
    commandId: 'cmd',
    commandType,
    status: 'applied',
    code: 'applied',
    payload,
    resultEntity: null,
    recordedAt: '2026-02-01T01:00:00.000Z'
  }
}

type Call = { method: string; params: Record<string, unknown> }

function fakeClient(reply: (method: string, params: Record<string, unknown>) => unknown) {
  const calls: Call[] = []
  const request = async <T,>(method: string, params?: unknown): Promise<T> => {
    calls.push({ method, params: (params ?? {}) as Record<string, unknown> })
    return reply(method, (params ?? {}) as Record<string, unknown>) as T
  }
  return { calls, request }
}

function environment(client: ReturnType<typeof fakeClient>): Pick<BusinessEnvironment, 'client' | 'selectWorkspaceDirectory'> {
  return {
    client: client as unknown as BusinessEnvironment['client'],
    selectWorkspaceDirectory: async () => ({ name: 'repo', projectPath: '/srv/repo' })
  }
}

let container: HTMLElement | null = null
let root: Root | null = null

const advance = async (ms: number): Promise<void> => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}
const flush = () => advance(0)

async function mount(element: ReactElement): Promise<HTMLElement> {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => { root!.render(element) })
  await flush()
  return container
}

function button(host: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(host.querySelectorAll('button')).find((element) => element.textContent?.trim() === label)
  if (!found) throw new Error(`missing button ${label}; saw: ${host.textContent}`)
  return found
}

function rowButton(host: HTMLElement, name: string): HTMLButtonElement {
  const found = Array.from(host.querySelectorAll<HTMLButtonElement>('.ln-automation-row'))
    .find((element) => element.textContent?.includes(name))
  if (!found) throw new Error(`missing row ${name}; saw: ${host.textContent}`)
  return found
}

async function click(element: HTMLElement): Promise<void> {
  await act(async () => { element.click() })
  await flush()
}

async function type(input: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set
  await act(async () => {
    setter?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await flush()
}

async function select(control: HTMLButtonElement, value: string): Promise<void> {
  const labels: Record<string, string> = { cron: '自定义', weekly: '每周', hourly: '每小时', monthly: '每月', days: '特定周几', once: '仅一次', closed: '已停用', manual: '手动触发' }
  await act(async () => { control.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
  await flush()
  const option = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))
    .find(item => item.textContent?.trim() === (labels[value] ?? value))
  if (!option) throw new Error(`missing choice ${value}`)
  await click(option)
}

async function submit(form: HTMLFormElement): Promise<void> {
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
  await flush()
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
afterEach(async () => {
  if (root) await act(async () => { root!.unmount() })
  vi.useRealTimers()
  container?.remove()
  root = null
  container = null
})

describe('the automation draft keeps only the fields this editor owns', () => {
  it('summarizes each of the six schedule kinds', () => {
    expect(scheduleSummary({ kind: 'daily', at: '09:00' })).toBe('每天 09:00')
    expect(scheduleSummary({ kind: 'weekdays', at: '18:30' })).toBe('工作日 18:30')
    expect(scheduleSummary({ kind: 'weekly', weekday: 'wednesday', at: '08:00' })).toBe('每周三 08:00')
    expect(scheduleSummary({ kind: 'once', date: '2026-02-01', at: '07:15' })).toBe('2026-02-01 07:15')
    expect(scheduleSummary({ kind: 'cron', expression: '0 9 * * 1-5' })).toBe('自定义 · 0 9 * * 1-5')
    expect(scheduleSummary({ kind: 'manual' })).toBe('手动触发')
  })

  it('reads a saved view back into the editor and refuses incomplete fields', () => {
    const saved = draftFrom(view({ schedule: { kind: 'weekly', weekday: 'sunday', at: '21:00' } }))
    expect(saved).toMatchObject({ name: '每日简报', prompt: '汇总今天的进展', scheduleKind: 'weekly', weekday: 'sunday', at: '21:00' })
    expect(definitionFrom({ ...saved, name: '  ' })).toEqual({ missing: 'name' })
    expect(definitionFrom({ ...saved, prompt: '' })).toEqual({ missing: 'prompt' })
    expect(definitionFrom({ ...saved, memberId: '' })).toEqual({ missing: 'member' })
    expect(definitionFrom({ ...saved, at: '9:00' })).toEqual({ missing: 'time' })
    expect(definitionFrom({ ...saved, scheduleKind: 'once', at: '21:00' })).toEqual({ missing: 'date' })
    expect(definitionFrom({ ...saved, scheduleKind: 'cron', cron: '0 9 *' })).toEqual({ missing: 'cron' })
    expect(definitionFrom({ ...saved, projectRef: { kind: 'directory', path: '  ' } })).toEqual({ missing: 'directory' })
    expect(definitionFrom(saved)).toEqual({
      definition: {
        name: '每日简报',
        prompt: '汇总今天的进展',
        memberId: 'agent_1',
        projectRef: { kind: 'quick_chat' },
        schedule: { kind: 'weekly', weekday: 'sunday', at: '21:00' },
        notifyChannels: []
      }
    })
  })
})

describe('previewing an unsaved schedule', () => {
  const ready = (occurrences: string[]): AutomationSchedulePreview => ({ status: 'ready', timezone: 'local', occurrences })

  async function editor(reply: (params: Record<string, unknown>) => unknown) {
    const client = fakeClient((method, params) => {
      if (method === 'automations.list') return { automations: [], nextCursor: null, truncated: false }
      if (method === 'automations.previewSchedule') return reply(params)
      throw new Error(method)
    })
    const host = await mount(createElement(AutomationWorkspace, { environment: environment(client), agents: AGENTS, onOpenThread: () => {} }))
    return {
      client, host,
      panel: host.querySelector<HTMLElement>('.ln-automation-preview')!,
      repeat: host.querySelector<HTMLButtonElement>('button[aria-label="重复"]')!
    }
  }

  it('debounces schedule edits and shows five scheduler-local runs without any create or run RPC', async () => {
    const times = [
      '2026-03-07T09:00:00-05:00', '2026-03-08T09:00:00-04:00', '2026-03-09T09:00:00-04:00',
      '2026-03-10T09:00:00-04:00', '2026-03-11T09:00:00-04:00'
    ]
    const { client, host, panel, repeat } = await editor(() => ready(times))
    await select(repeat, 'cron')
    const cron = host.querySelector<HTMLInputElement>('input[aria-label="5 段 Cron 表达式"]')!
    await type(cron, '0 8 * * *')
    await advance(200)
    await type(cron, '0 9 * * *')
    await advance(249)
    expect(client.calls.map(call => call.method)).toEqual(['automations.list'])
    await advance(1)

    expect(client.calls.at(-1)).toEqual({ method: 'automations.previewSchedule', params: {
      scheduleKind: 'cron', scheduleExpr: '0 9 * * *', timezone: 'local'
    } })
    const rendered = Array.from(panel.querySelectorAll('time'))
    expect(rendered.map(time => time.getAttribute('datetime'))).toEqual(times)
    expect(rendered[0]!.textContent).toContain('2026-03-07 09:00 UTC-05:00')
    expect(rendered[1]!.textContent).toContain('2026-03-08 09:00 UTC-04:00')
    expect(panel.textContent).toContain('按运行任务的设备时间显示')

    await type(host.querySelector<HTMLTextAreaElement>('textarea')!, '不影响预览')
    await advance(300)
    expect(client.calls.map(call => call.method)).toEqual(['automations.list', 'automations.previewSchedule'])
  })

  it('discards the older in-flight reply even if it completes after the new preview', async () => {
    let resolveOld!: (result: AutomationSchedulePreview) => void
    const current = '2026-01-12T09:00:00+01:00'
    const { client, panel, repeat } = await editor(params => params.scheduleKind === 'daily'
      ? new Promise<AutomationSchedulePreview>(resolve => { resolveOld = resolve })
      : ready([current]))
    await advance(250)
    await select(repeat, 'weekly')
    await advance(250)
    expect(client.calls.at(-1)?.params.scheduleExpr).toBe('monday 09:00')
    expect(panel.querySelector('time')?.getAttribute('datetime')).toBe(current)
    await act(async () => { resolveOld(ready(['2026-01-09T09:00:00+01:00'])) })
    expect(panel.querySelector('time')?.getAttribute('datetime')).toBe(current)
  })

  it('a6_f29_2 discards the older in-flight reply even if it completes after the new preview', async () => {
    let resolveOld!: (result: AutomationSchedulePreview) => void
    const current = '2026-01-12T09:00:00+01:00'
    const { client, panel, repeat } = await editor(params => params.scheduleKind === 'daily'
      ? new Promise<AutomationSchedulePreview>(resolve => { resolveOld = resolve })
      : ready([current]))
    await advance(250)
    await select(repeat, 'weekly')
    await advance(250)
    expect(client.calls.at(-1)?.params.scheduleExpr).toBe('monday 09:00')
    expect(panel.querySelector('time')?.getAttribute('datetime')).toBe(current)
    await act(async () => { resolveOld(ready(['2028-02-29T09:00:00+01:00'])) })
    expect(panel.querySelector('time')?.getAttribute('datetime')).toBe(current)
  })

  it('a6_f29_1 discards the older in-flight reply even if it completes after the new preview', async () => {
    let resolveOld!: (result: AutomationSchedulePreview) => void
    const current = '2026-01-12T09:00:00+01:00'
    const { client, panel, repeat } = await editor(params => params.scheduleKind === 'daily'
      ? new Promise<AutomationSchedulePreview>(resolve => { resolveOld = resolve })
      : ready([current]))
    await advance(250)
    await select(repeat, 'weekly')
    await advance(250)
    expect(client.calls.at(-1)?.params.scheduleExpr).toBe('monday 09:00')
    expect(panel.querySelector('time')?.getAttribute('datetime')).toBe(current)
    await act(async () => { resolveOld(ready(['2026-12-01T09:00:00+01:00'])) })
    expect(panel.querySelector('time')?.getAttribute('datetime')).toBe(current)
  })

  it('a6_f29_0 discards the older in-flight reply even if it completes after the new preview', async () => {
    let resolveOld!: (result: AutomationSchedulePreview) => void
    const current = '2026-01-12T09:00:00+01:00'
    const { client, panel, repeat } = await editor(params => params.scheduleKind === 'daily'
      ? new Promise<AutomationSchedulePreview>(resolve => { resolveOld = resolve })
      : ready([current]))
    await advance(250)
    await select(repeat, 'weekly')
    await advance(250)
    expect(client.calls.at(-1)?.params.scheduleExpr).toBe('monday 09:00')
    expect(panel.querySelector('time')?.getAttribute('datetime')).toBe(current)
    await act(async () => { resolveOld(ready(['2026-01-01T09:00:00+01:00'])) })
    expect(panel.querySelector('time')?.getAttribute('datetime')).toBe(current)
  })

  it('shows incomplete input and Core validation errors inline instead of stale dates', async () => {
    const { client, host, panel, repeat } = await editor(params => params.scheduleKind === 'cron'
      ? { status: 'invalid', code: 'automation.invalid_schedule', message: 'Cron expression has no future occurrence' }
      : ready(['2026-01-09T09:00:00+00:00']))
    await advance(250)
    expect(panel.querySelector('time')).not.toBeNull()
    await select(repeat, 'cron')
    const cron = host.querySelector<HTMLInputElement>('input[aria-label="5 段 Cron 表达式"]')!
    await type(cron, '0 9 *')
    expect(panel.textContent).toContain('请填写五段')
    expect(panel.querySelector('time')).toBeNull()
    await type(cron, '0 9 31 2 *')
    await advance(250)
    expect(panel.textContent).toContain('这个时间无法运行：Cron expression has no future occurrence')
    expect(panel.querySelector('time')).toBeNull()
    expect(client.calls.map(call => call.method)).toEqual(['automations.list', 'automations.previewSchedule', 'automations.previewSchedule'])
  })

  it('previews hourly, monthly and specific-weekday presets as five-field Cron with local time', async () => {
    const { client, host, panel, repeat } = await editor(() => ready(['2026-01-12T09:30:00+01:00']))
    await select(repeat, 'hourly')
    await advance(250)
    expect(client.calls.at(-1)?.params).toEqual({ scheduleKind: 'cron', scheduleExpr: '0 * * * *', timezone: 'local' })
    expect(panel.textContent).toContain('每小时')
    await type(host.querySelector<HTMLInputElement>('input[aria-label="分钟"]')!, '30')
    await advance(250)
    expect(client.calls.at(-1)?.params).toEqual({ scheduleKind: 'cron', scheduleExpr: '30 * * * *', timezone: 'local' })
    await select(repeat, 'monthly')
    await advance(250)
    expect(client.calls.at(-1)?.params).toEqual({ scheduleKind: 'cron', scheduleExpr: '30 9 1 * *', timezone: 'local' })
    await select(host.querySelector<HTMLButtonElement>('button[aria-label="每月第几日"]')!, '15')
    await advance(250)
    expect(client.calls.at(-1)?.params).toEqual({ scheduleKind: 'cron', scheduleExpr: '30 9 15 * *', timezone: 'local' })
    await select(repeat, 'days')
    await advance(250)
    expect(client.calls.at(-1)?.params).toEqual({ scheduleKind: 'cron', scheduleExpr: '30 9 * * 1', timezone: 'local' })
    await click(button(host, '周三'))
    await advance(250)
    expect(client.calls.at(-1)?.params).toEqual({ scheduleKind: 'cron', scheduleExpr: '30 9 * * 1,3', timezone: 'local' })
    expect(panel.textContent).toContain('每周一、周三 09:30')
  })

  it('never previews an empty weekday selection, invalid date or out-of-range visual fields', async () => {
    const { client, host, panel, repeat } = await editor(() => ready(['2026-01-12T09:00:00+01:00']))
    await select(repeat, 'once')
    await advance(250)
    expect(panel.textContent).toContain('请选择日期')
    expect(panel.querySelector('time')).toBeNull()

    await select(repeat, 'days')
    await advance(250)
    const callsAfterDays = client.calls.length
    expect(client.calls.at(-1)?.params).toEqual({ scheduleKind: 'cron', scheduleExpr: '0 9 * * 1', timezone: 'local' })
    await click(button(host, '周一'))
    expect(button(host, '周一').getAttribute('aria-pressed')).toBe('true')
    await advance(250)
    expect(client.calls.length).toBe(callsAfterDays)

    await select(repeat, 'hourly')
    await advance(250)
    const callsAfterHourly = client.calls.length
    await type(host.querySelector<HTMLInputElement>('input[aria-label="分钟"]')!, '99')
    await advance(250)
    expect(client.calls.length).toBe(callsAfterHourly)
    expect(panel.textContent).toContain('请选择时间')
    expect(panel.querySelector('time')).toBeNull()
  })

  it('keeps previews on the scheduler local timezone and surfaces Core timezone rejection', async () => {
    const { client, host, panel, repeat } = await editor(() => ({
      status: 'invalid', code: 'automation.invalid_schedule',
      message: "Automation schedules use the scheduler's local timezone"
    }))
    await select(repeat, 'monthly')
    await advance(250)
    expect(client.calls.at(-1)?.params).toMatchObject({ scheduleKind: 'cron', timezone: 'local' })
    expect(host.querySelector('button[aria-label="时区"]')).toBeNull()
    expect(host.querySelector('select')).toBeNull()
    expect(host.querySelectorAll('.ln-automation-card')).toHaveLength(3)
    expect(panel.textContent).toContain("这个时间无法运行：Automation schedules use the scheduler's local timezone")
  })
})

describe('the 定时任务 workspace reads Core and sends the shared command payloads', () => {
  it('lists automations and forwards search and filter to Core', async () => {
    const client = fakeClient((method) => {
      if (method === 'automations.list') return { automations: [view()], nextCursor: null, truncated: false }
      throw new Error(method)
    })
    const host = await mount(createElement(AutomationWorkspace, { environment: environment(client), agents: AGENTS, onOpenThread: () => {} }))
    expect(host.textContent).toContain('每日简报')
    expect(host.textContent).toContain('每天 09:00')
    expect(host.textContent).toContain('小满')
    expect(host.textContent).toContain('下次')
    expect(client.calls[0]).toMatchObject({ method: 'automations.list', params: { status: 'all' } })

    const searchForm = host.querySelector<HTMLFormElement>('.ln-automation-search')!
    await type(searchForm.querySelector<HTMLInputElement>('input')!, '简报')
    await submit(searchForm)
    expect(client.calls.at(-1)).toMatchObject({ method: 'automations.list', params: { status: 'all', query: '简报' } })

    const filterSelect = host.querySelector<HTMLButtonElement>('.ln-automation-filter button[aria-label="筛选定时任务"]')!
    await select(filterSelect, 'closed')
    expect(client.calls.at(-1)).toMatchObject({ method: 'automations.list', params: { status: 'closed', query: '简报' } })
  })

  it('creates an automation with a command id and re-reads the list', async () => {
    const created = view({ automationId: 'atm_new', version: 1, name: '新任务', schedule: { kind: 'manual' } })
    const client = fakeClient((method) => {
      if (method === 'automations.list') return { automations: [], nextCursor: null, truncated: false }
      if (method === 'automations.create') return applied({ ...created }, 'automations.create')
      throw new Error(method)
    })
    const host = await mount(createElement(AutomationWorkspace, { environment: environment(client), agents: AGENTS, onOpenThread: () => {} }))

    const detail = host.querySelector('.ln-automation-form')!
    await type(detail.querySelector<HTMLInputElement>('input')!, '新任务')
    await type(detail.querySelector<HTMLTextAreaElement>('textarea')!, '请整理今天的待办')
    await select(detail.querySelector<HTMLButtonElement>('button[aria-label="重复"]')!, 'manual')
    await click(button(host, '保存'))

    const call = client.calls.find((entry) => entry.method === 'automations.create')!
    expect(typeof call.params.commandId).toBe('string')
    expect(call.params.commandId).toMatch(/^[0-9a-f-]{36}$/)
    expect(call.params.command).toEqual({
      name: '新任务',
      prompt: '请整理今天的待办',
      memberId: 'agent_1',
      projectRef: { kind: 'quick_chat' },
      schedule: { kind: 'manual' },
      notifyChannels: []
    })
    expect(client.calls.filter((entry) => entry.method === 'automations.list').length).toBeGreaterThan(1)
  })

  it('updates only editable fields and leaves notify channels and thread naming alone', async () => {
    const current = view()
    const updated = view({ name: '改名后的简报', version: 4 })
    const client = fakeClient((method) => {
      if (method === 'automations.list') return { automations: [current], nextCursor: null, truncated: false }
      if (method === 'automations.runs.list') return { runs: [], nextCursor: null, truncated: false }
      if (method === 'automations.update') return applied({ ...updated }, 'automations.update')
      if (method === 'automations.get') return updated
      throw new Error(method)
    })
    const host = await mount(createElement(AutomationWorkspace, { environment: environment(client), agents: AGENTS, onOpenThread: () => {} }))
    await click(rowButton(host, '每日简报'))

    const detail = host.querySelector('.ln-automation-form')!
    await type(detail.querySelector<HTMLInputElement>('input')!, '改名后的简报')
    await click(button(host, '保存'))

    const call = client.calls.find((entry) => entry.method === 'automations.update')!
    const command = call.params.command as Record<string, unknown>
    expect(Object.keys(command).sort()).toEqual(['automationId', 'expectedVersion', 'memberId', 'name', 'projectRef', 'prompt', 'schedule'])
    expect(command).toMatchObject({ automationId: 'atm_1', expectedVersion: 3, name: '改名后的简报', prompt: '汇总今天的进展' })
    expect(JSON.stringify(call.params)).not.toContain('notifyChannels')
    expect(JSON.stringify(call.params)).not.toContain('threadNaming')
  })

  it('closes and reopens through the versioned commands', async () => {
    let current = view()
    const client = fakeClient((method) => {
      if (method === 'automations.list') return { automations: [current], nextCursor: null, truncated: false }
      if (method === 'automations.runs.list') return { runs: [], nextCursor: null, truncated: false }
      if (method === 'automations.get') return current
      if (method === 'automations.close') {
        current = view({ enabled: false, version: 4, nextRunAt: null })
        return applied({ ...current }, 'automations.close')
      }
      if (method === 'automations.update') {
        current = view({ enabled: true, version: 5 })
        return applied({ ...current }, 'automations.update')
      }
      throw new Error(method)
    })
    const host = await mount(createElement(AutomationWorkspace, { environment: environment(client), agents: AGENTS, onOpenThread: () => {} }))
    await click(rowButton(host, '每日简报'))

    await click(button(host, '关闭'))
    const closed = client.calls.find((entry) => entry.method === 'automations.close')!
    expect(closed.params.command).toEqual({ automationId: 'atm_1', expectedVersion: 3 })

    await click(button(host, '启用'))
    const reopened = client.calls.find((entry) => entry.method === 'automations.update')!
    expect(reopened.params.command).toMatchObject({ automationId: 'atm_1', expectedVersion: 4, enabled: true })
  })

  it('reports a started run and opens only the real thread it names', async () => {
    const result: AutomationRunLaunch = { status: 'started', threadId: 'thread_run_1', runId: 'run_1', reason: null }
    const client = fakeClient((method) => {
      if (method === 'automations.list') return { automations: [view()], nextCursor: null, truncated: false }
      if (method === 'automations.runs.list') return { runs: [], nextCursor: null, truncated: false }
      if (method === 'automations.run') return applied({ ...result }, 'automations.run')
      throw new Error(method)
    })
    const opened: string[] = []
    const host = await mount(createElement(AutomationWorkspace, { environment: environment(client), agents: AGENTS, onOpenThread: (id) => opened.push(id) }))
    await click(rowButton(host, '每日简报'))

    await click(button(host, '运行一次'))
    expect(client.calls.find((entry) => entry.method === 'automations.run')!.params.command).toEqual({ automationId: 'atm_1' })
    expect(host.querySelector('[data-run-status="started"]')?.textContent).toContain('任务已开始')
    expect(opened).toEqual(['thread_run_1'])
  })

  it('refuses to open a failed run even when Core names a thread', async () => {
    const client = fakeClient((method) => {
      if (method === 'automations.list') return { automations: [view()], nextCursor: null, truncated: false }
      if (method === 'automations.runs.list') return { runs: [], nextCursor: null, truncated: false }
      if (method === 'automations.run') return applied({ status: 'failed', threadId: 'thread_other', runId: 'run_2', reason: '队员当前不可用' }, 'automations.run')
      throw new Error(method)
    })
    const opened: string[] = []
    const host = await mount(createElement(AutomationWorkspace, { environment: environment(client), agents: AGENTS, onOpenThread: (id) => opened.push(id) }))
    await click(rowButton(host, '每日简报'))

    await click(button(host, '运行一次'))
    const notice = host.querySelector('[data-run-status="failed"]')!
    expect(notice.textContent).toContain('任务启动失败')
    expect(notice.textContent).toContain('队员当前不可用')
    expect(opened).toEqual([])
  })

  it('asks before deleting and keeps runs with Core', async () => {
    const client = fakeClient((method) => {
      if (method === 'automations.list') return { automations: [view()], nextCursor: null, truncated: false }
      if (method === 'automations.runs.list') return { runs: [], nextCursor: null, truncated: false }
      if (method === 'automations.delete') return applied({ automationId: 'atm_1' }, 'automations.delete')
      throw new Error(method)
    })
    const host = await mount(createElement(AutomationWorkspace, { environment: environment(client), agents: AGENTS, onOpenThread: () => {} }))
    await click(rowButton(host, '每日简报'))

    await click(button(host, '删除'))
    expect(client.calls.some((entry) => entry.method === 'automations.delete')).toBe(false)
    expect(host.textContent).toContain('只删除定时任务，保留运行记录和对话')

    await click(button(host, '取消'))
    expect(client.calls.some((entry) => entry.method === 'automations.delete')).toBe(false)

    await click(button(host, '删除'))
    await click(button(host, '确认删除'))
    const call = client.calls.find((entry) => entry.method === 'automations.delete')!
    expect(call.params.command).toEqual({ automationId: 'atm_1', expectedVersion: 3 })
  })

  it('shows the run history Core recorded and links only runs with a thread', async () => {
    const runs = [
      runSummary({ runId: 'run_running', status: 'running', threadId: 'thread_a', endedAt: null }),
      runSummary({ runId: 'run_cancelling', status: 'cancelling' }),
      runSummary({ runId: 'run_completed', status: 'completed' }),
      runSummary({ runId: 'run_failed', status: 'failed', threadId: 'thread_b', reason: 'runtime offline' }),
      runSummary({ runId: 'run_skipped', status: 'skipped', reason: 'overlap' })
    ]
    const client = fakeClient((method) => {
      if (method === 'automations.list') return { automations: [view()], nextCursor: null, truncated: false }
      if (method === 'automations.runs.list') return { runs, nextCursor: null, truncated: false }
      throw new Error(method)
    })
    const opened: string[] = []
    const host = await mount(createElement(AutomationWorkspace, { environment: environment(client), agents: AGENTS, onOpenThread: (id) => opened.push(id) }))
    await click(rowButton(host, '每日简报'))

    expect(client.calls.find((entry) => entry.method === 'automations.runs.list')!.params).toMatchObject({ automationId: 'atm_1' })
    const entries = Array.from(host.querySelectorAll('.ln-automation-run'))
    expect(entries.map((entry) => entry.getAttribute('data-run-status'))).toEqual(['running', 'cancelling', 'completed', 'failed', 'skipped'])
    expect(entries.map((entry) => entry.querySelector('button') !== null)).toEqual([true, false, false, true, false])
    expect(entries[0]!.textContent).toContain('运行中')
    expect(entries[4]!.textContent).toContain('已跳过')

    await click(entries[3]!.querySelector('button')!)
    expect(opened).toEqual(['thread_b'])
  })

  it('creates an automation from the hourly visual preset as existing Cron', async () => {
    const created = view({ automationId: 'atm_new', version: 1, name: '每小时巡检', schedule: { kind: 'cron', expression: '30 * * * *' } })
    const client = fakeClient((method) => {
      if (method === 'automations.list') return { automations: [], nextCursor: null, truncated: false }
      if (method === 'automations.create') return applied({ ...created }, 'automations.create')
      throw new Error(method)
    })
    const host = await mount(createElement(AutomationWorkspace, { environment: environment(client), agents: AGENTS, onOpenThread: () => {} }))
    const detail = host.querySelector('.ln-automation-form')!
    await type(detail.querySelector<HTMLInputElement>('input')!, '每小时巡检')
    await type(detail.querySelector<HTMLTextAreaElement>('textarea')!, '整理最新进展')
    await select(detail.querySelector<HTMLButtonElement>('button[aria-label="重复"]')!, 'hourly')
    await type(host.querySelector<HTMLInputElement>('input[aria-label="分钟"]')!, '30')
    await click(button(host, '保存'))
    const call = client.calls.find((entry) => entry.method === 'automations.create')!
    expect(call.params.command).toMatchObject({ schedule: { kind: 'cron', expression: '30 * * * *' } })
    expect(JSON.stringify(call.params)).not.toContain('preset')
  })

  it('keeps an existing raw custom Cron expression when saved without edits', async () => {
    const expression = '*/15 9-18 * * 1-5'
    const current = view({ schedule: { kind: 'cron', expression } })
    const client = fakeClient((method) => {
      if (method === 'automations.list') return { automations: [current], nextCursor: null, truncated: false }
      if (method === 'automations.runs.list') return { runs: [], nextCursor: null, truncated: false }
      if (method === 'automations.update') return applied({ ...current }, 'automations.update')
      if (method === 'automations.get') return current
      throw new Error(method)
    })
    const host = await mount(createElement(AutomationWorkspace, { environment: environment(client), agents: AGENTS, onOpenThread: () => {} }))
    await click(rowButton(host, '每日简报'))
    const cron = host.querySelector<HTMLInputElement>('input[aria-label="5 段 Cron 表达式"]')!
    expect(cron.value).toBe(expression)
    await click(button(host, '保存'))
    const call = client.calls.find((entry) => entry.method === 'automations.update')!
    expect((call.params.command as Record<string, unknown>).schedule).toEqual({ kind: 'cron', expression })
  })

  it('reopens a canonical visual monthly Cron as visual controls and saves it unchanged', async () => {
    const expression = '0 10 15 * *'
    const current = view({ schedule: { kind: 'cron', expression } })
    const client = fakeClient((method) => {
      if (method === 'automations.list') return { automations: [current], nextCursor: null, truncated: false }
      if (method === 'automations.runs.list') return { runs: [], nextCursor: null, truncated: false }
      if (method === 'automations.update') return applied({ ...current }, 'automations.update')
      if (method === 'automations.get') return current
      throw new Error(method)
    })
    const host = await mount(createElement(AutomationWorkspace, { environment: environment(client), agents: AGENTS, onOpenThread: () => {} }))
    await click(rowButton(host, '每日简报'))
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="每月第几日"]')?.textContent).toBe('15')
    expect(host.querySelector<HTMLInputElement>('input[aria-label="时间"]')?.value).toBe('10:00')
    await click(button(host, '保存'))
    const call = client.calls.find((entry) => entry.method === 'automations.update')!
    expect((call.params.command as Record<string, unknown>).schedule).toEqual({ kind: 'cron', expression })
  })
})
