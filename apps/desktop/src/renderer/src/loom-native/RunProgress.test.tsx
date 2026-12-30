// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentRunView } from '@contracts'
import { RunProgress, type RunProgressProps } from './RunningActivity'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const run = (over: Partial<AgentRunView> = {}): AgentRunView => ({
  id: 'r1', threadTurnId: null, conversationId: 'th', agentId: 'a', taskId: null,
  responsibilityKey: 'k', responsibilityGeneration: 0, purpose: '', completionRole: 'required',
  status: 'running', waitReason: null, cancelRequestedAt: null, cancelReasonCode: null, cancelAcknowledgedAt: null,
  terminalResolutionSource: null, terminalReasonCode: null, failure: null,
  runtimeModel: null, executionEpoch: 0, permissionSemantics: 'core_enforced_v1', invocationKind: 'direct',
  triggerDeliveryGeneration: 0, a2aParentAgentRunId: null, a2aRootAgentRunId: null, a2aDepth: 0,
  executionEvidenceCount: 0, executionEvidenceChangeSequence: 0, hasUnsettledExternalEffects: false,
  workspace: null, startingGitObservation: null, endingGitObservation: null, version: 1,
  createdAt: '2026-11-22T00:00:00.000Z', startedAt: '2026-11-22T00:00:00.000Z',
  endedAt: null, updatedAt: '2026-11-22T00:00:39.000Z', ...over
})

const props = (over: Partial<RunProgressProps> = {}): RunProgressProps => ({
  runs: [],
  nameFor: agentId => agentId === 'a' ? 'Nova' : agentId === 'b' ? 'Iris' : agentId === 'c' ? 'Nora' : agentId,
  waitingRuns: new Set<string>(),
  pendingApprovalRunIds: [],
  stoppingRunIds: [],
  expanded: false,
  onExpandedChange: () => {},
  ...over
})

const html = (over: Partial<RunProgressProps> = {}): string =>
  renderToStaticMarkup(createElement(RunProgress, props(over)))

const toggleTag = (markup: string): string =>
  markup.match(/<button[^>]*aria-expanded="(?:true|false)"[^>]*>/u)?.[0] ?? ''

const controlsId = (markup: string): string =>
  toggleTag(markup).match(/aria-controls="([^"]+)"/u)?.[1] ?? ''

const item = (markup: string, id: string): string =>
  markup.match(new RegExp(`<li[^>]*data-run-id="${id}"[^>]*>[\\s\\S]*?</li>`, 'u'))?.[0] ?? ''

describe('RunProgress task capsule', () => {
  it('returns null without active runs', () => {
    expect(html()).toBe('')
    expect(html({ runs: [run({ status: 'succeeded', endedAt: '2026-11-22T00:00:10.000Z' })] })).toBe('')
  })

  it('keeps the single RunningActivity stop and renders details only while open', () => {
    const single = run({ executionToolCount: 2, inputSummary: '整理发布说明' })
    const collapsed = html({ runs: [single], onStopRun: () => {} })
    expect(collapsed).toContain('ln-running-status')
    expect(collapsed).toContain('data-state="working"')
    expect(collapsed).toContain('Nova正在处理')
    expect(collapsed).toContain('aria-label="停止本次运行"')
    expect(collapsed).toContain('>停止</button>')
    expect(collapsed).toContain('class="ln-action"')
    expect(collapsed).toContain('ln-icon')
    expect(toggleTag(collapsed)).toContain('aria-expanded="false"')
    expect(toggleTag(collapsed)).not.toContain('ln-thinking-toggle')
    expect(collapsed).not.toContain('ln-chat-tools-body')
    const id = controlsId(collapsed)
    expect(id).not.toBe('')
    expect(collapsed).toMatch(new RegExp(`id="${id}"[^>]*hidden=""`, 'u'))
    expect(collapsed).not.toContain('整理发布说明')
    expect(collapsed).not.toContain('ln-run-task')

    const expanded = html({ runs: [single], onStopRun: () => {}, expanded: true })
    expect(toggleTag(expanded)).toContain('aria-expanded="true"')
    expect(expanded).not.toMatch(new RegExp(`id="${controlsId(expanded)}"[^>]*hidden=""`, 'u'))
    expect(expanded).toContain('整理发布说明')
    expect(expanded).toContain('ln-run-task')
    expect(expanded).toContain('执行中')
    expect(expanded).toContain('工具 2 项')
    expect(expanded).toContain('工作了')
    expect(expanded).not.toContain('权限由')
    expect(expanded).not.toContain('仅提示')
    expect(expanded).not.toContain('开始于')
    expect(expanded.match(/aria-label="停止本次运行"/gu)).toHaveLength(1)
    expect(expanded).not.toContain('aria-label="停止：Nova"')
  })

  it('does not call a stopping single run working and disables its stop', () => {
    const stopping = html({
      runs: [run({ cancelRequestedAt: '2026-11-22T00:01:00.000Z' })],
      onStopRun: () => {}, expanded: true
    })
    expect(stopping).toContain('data-state="stopping"')
    expect(stopping).toContain('正在停止…')
    expect(stopping).not.toContain('正在处理')
    const stop = stopping.match(/<button[^>]*aria-label="停止本次运行"[^>]*>/u)?.[0] ?? ''
    expect(stop).toContain('disabled=""')
  })

  it('keeps queued out of running and hides unknown tools and unstarted time', () => {
    const queued = html({
      runs: [run({
        status: 'queued', waitReason: null, startedAt: null,
        createdAt: '2026-11-22T00:00:00.000Z', executionEvidenceCount: 4
      })],
      expanded: true
    })
    expect(queued).toContain('Nova · 排队中')
    expect(queued).toContain('排队中')
    expect(queued).not.toContain('正在处理')
    expect(queued).not.toContain('执行中')
    expect(queued).not.toContain('正在运行')
    expect(queued).not.toContain('工作了')
    expect(queued).not.toMatch(/工具 \d/u)
    expect(html({ runs: [run({ executionToolCount: 0 })], expanded: true })).toContain('工具 0 项')
  })

  it('keeps the waiting copy, opens no stop for waiting items and marks approval only in details', () => {
    const question = html({
      runs: [run({ status: 'waiting', waitReason: 'user_input' })],
      waitingRuns: new Set(['r1']), onStopRun: () => {}, expanded: true
    })
    expect(question).toContain('Nova · 等你回答')
    expect(question).not.toContain('aria-label="停止本次运行"')
    expect(question).not.toContain('aria-label="停止：Nova"')
    expect(question).not.toMatch(/同意|批准|拒绝|允许/u)

    const approval = html({
      runs: [run({ status: 'waiting', waitReason: 'approval' })],
      waitingRuns: new Set(['r1']), pendingApprovalRunIds: ['r1'],
      onStopRun: () => {}, expanded: true
    })
    expect(approval).toContain('Nova · 等待审批')
    expect(approval).not.toContain('等你回答')
    expect(approval).toContain('等待审批')
    expect(approval).not.toContain('aria-label="停止本次运行"')
    expect(approval).not.toContain('aria-label="停止：Nova"')
    expect(approval).not.toMatch(/同意|批准|拒绝|允许/u)
  })

  it('folds multiple runs by run id, prioritizes states and stops only exact eligible runs', () => {
    const runs = [
      run({ id: 'r1', agentId: 'a', cancelRequestedAt: '2026-11-22T00:01:00.000Z' }),
      run({ id: 'r2', agentId: 'a', executionToolCount: 0 }),
      run({ id: 'r3', agentId: 'b', status: 'waiting', waitReason: 'approval' }),
      run({ id: 'r4', agentId: 'c', status: 'queued', waitReason: null, startedAt: null })
    ]
    const common = {
      runs, waitingRuns: new Set(['r3']), pendingApprovalRunIds: ['r3'],
      onStopRun: () => {}, expanded: true
    }
    const multi = html(common)
    expect(multi).toContain('3 位助手 · 1 项等待审批 · 1 项正在停止')
    expect(multi.match(/aria-expanded=/gu)).toHaveLength(1)
    expect(multi).toContain('data-run-id="r1"')
    expect(multi).toContain('data-run-id="r2"')
    expect(item(multi, 'r1')).toContain('正在停止…')
    expect(item(multi, 'r1')).not.toContain('正在处理')
    expect(item(multi, 'r1')).toContain('disabled=""')
    expect(item(multi, 'r2')).toContain('执行中')
    expect(item(multi, 'r2')).toContain('工具 0 项')
    expect(item(multi, 'r2')).toContain('工作了')
    expect(item(multi, 'r2')).toContain('停止：Nova')
    expect(item(multi, 'r2')).not.toContain('disabled=""')
    expect(item(multi, 'r3')).toContain('等待审批')
    expect(item(multi, 'r3')).not.toContain('<button')
    expect(item(multi, 'r4')).toContain('排队中')
    expect(item(multi, 'r4')).not.toContain('工作了')
    expect(item(multi, 'r4')).not.toContain('工具 ')
    expect(item(multi, 'r4')).toContain('停止：Nora')
    expect(multi).not.toMatch(/同意|批准|拒绝|允许/u)

    const collapsed = html({ ...common, expanded: false })
    expect(collapsed).not.toContain('ln-run-task')
    expect(collapsed).not.toContain('Nova')
    expect(collapsed).not.toContain('整理')
    expect(collapsed).toMatch(new RegExp(`id="${controlsId(collapsed)}"[^>]*hidden=""`, 'u'))

    const queuedOnly = html({ runs: [run({ id: 'q1', status: 'queued', startedAt: null }), run({ id: 'q2', status: 'queued', startedAt: null })] })
    expect(queuedOnly).toContain('2 项排队中')
    expect(queuedOnly).not.toContain('正在处理')
    expect(queuedOnly).not.toContain('执行中')
  })

  it('keeps multi-task blockers first while stopping wins on its own row and blockers never get stop', () => {
    const runs = [
      run({ id: 'r1', agentId: 'a', cancelRequestedAt: '2026-11-22T00:01:00.000Z' }),
      run({ id: 'r2', agentId: 'b', status: 'waiting', waitReason: 'approval', cancelRequestedAt: '2026-11-22T00:01:00.000Z' }),
      run({ id: 'r3', agentId: 'c', status: 'waiting', waitReason: 'user_input', cancelRequestedAt: '2026-11-22T00:01:00.000Z' }),
      run({ id: 'r4', agentId: 'a', status: 'queued', waitReason: null, startedAt: null })
    ]
    const common = {
      runs, waitingRuns: new Set(['r2', 'r3']), pendingApprovalRunIds: ['r2'],
      onStopRun: () => {}, expanded: true
    }
    const multi = html(common)
    expect(multi).toContain('3 位助手 · 1 项等待审批 · 1 项等你回答 · 3 项正在停止')
    expect(item(multi, 'r1')).toContain('正在停止…')
    expect(item(multi, 'r1')).toContain('disabled=""')
    expect(item(multi, 'r2')).toContain('正在停止…')
    expect(item(multi, 'r2')).not.toContain('<button')
    expect(item(multi, 'r3')).toContain('正在停止…')
    expect(item(multi, 'r3')).not.toContain('<button')
    expect(item(multi, 'r4')).toContain('排队中')
    expect(item(multi, 'r4')).toContain('停止：Nova')

    const questionOnly = html({ ...common, runs: [runs[0], runs[2]] })
    expect(questionOnly).toContain('2 位助手 · 1 项等你回答 · 2 项正在停止')

    const singleStoppingApproval = html({
      runs: [run({ id: 'r1', agentId: 'a', status: 'waiting', waitReason: 'approval', cancelRequestedAt: '2026-11-22T00:01:00.000Z' })],
      waitingRuns: new Set(['r1']), pendingApprovalRunIds: ['r1'], onStopRun: () => {}, expanded: true
    })
    expect(singleStoppingApproval).toContain('Nova · 正在停止…')
    expect(singleStoppingApproval).toContain('data-state="stopping"')
    expect(singleStoppingApproval).not.toContain('Nova · 等待审批')
    expect(singleStoppingApproval).not.toContain('aria-label="停止本次运行"')
    expect(singleStoppingApproval).not.toContain('aria-label="停止：Nova"')

    const singleApproval = html({
      runs: [run({ id: 'r1', agentId: 'a', status: 'waiting', waitReason: 'approval' })],
      waitingRuns: new Set(['r1']), pendingApprovalRunIds: ['r1'], onStopRun: () => {}, expanded: true
    })
    expect(singleApproval).toContain('Nova · 等待审批')
    expect(singleApproval).not.toContain('aria-label="停止本次运行"')
    expect(singleApproval).not.toContain('aria-label="停止：Nova"')

    const singleQuestion = html({
      runs: [run({ id: 'r1', agentId: 'a', status: 'waiting', waitReason: 'user_input' })],
      waitingRuns: new Set(['r1']), onStopRun: () => {}, expanded: true
    })
    expect(singleQuestion).toContain('Nova · 等你回答')
    expect(singleQuestion).not.toContain('aria-label="停止本次运行"')
    expect(singleQuestion).not.toContain('aria-label="停止：Nova"')
  })

  it('counts distinct assistants and keeps the team stable across tool updates', () => {
    const runs = [
      run({ id: 'r1', agentId: 'a', executionToolCount: 0 }),
      run({ id: 'r2', agentId: 'a', executionToolCount: 1 }),
      run({ id: 'r3', agentId: 'b', executionToolCount: 2 }),
      run({ id: 'r4', agentId: 'b', executionToolCount: 3 }),
      run({ id: 'r5', agentId: 'c', executionToolCount: 4 })
    ]
    const first = html({ runs, expanded: true })
    expect(first).toContain('3 位助手 · 5 项正在处理')
    expect(first).toContain('工具 0 项')
    expect(first).toContain('工具 4 项')
    const updated = html({ runs: runs.map((entry, index) => ({ ...entry, executionToolCount: 40 - index })), expanded: true })
    expect(updated).toContain('3 位助手 · 5 项正在处理')
    expect(updated.indexOf('data-run-id="r1"')).toBeLessThan(updated.indexOf('data-run-id="r2"'))
    expect(updated.indexOf('data-run-id="r2"')).toBeLessThan(updated.indexOf('data-run-id="r3"'))
    expect(updated.indexOf('data-run-id="r3"')).toBeLessThan(updated.indexOf('data-run-id="r4"'))
    expect(updated.indexOf('data-run-id="r4"')).toBeLessThan(updated.indexOf('data-run-id="r5"'))
    expect(html({ runs: [run({ id: 's1', agentId: 'a' }), run({ id: 's2', agentId: 'a' })] })).toContain('2 项正在处理')
    expect(html({ runs: [run({ id: 'd1', agentId: 'a' }), run({ id: 'd2', agentId: 'b' })] })).toContain('2 位助手 · 2 项正在处理')
  })

  it('projects active runs once and preserves state and aria for mixed snapshots', () => {
    const markup = html({
      runs: [run({ id: 'old', status: 'succeeded', endedAt: '2026-11-22T00:01:00.000Z' }), run({ id: 'r1', agentId: 'a' })],
      onStopRun: () => {}
    })
    expect(markup).not.toContain('data-run-id="old"')
    expect(markup).toContain('data-state="working"')
    expect(markup).toContain('aria-busy="true"')
    expect(markup).toContain('aria-expanded="false"')
    expect(markup).toContain('aria-label="停止本次运行"')
  })

  it('shows the question hint only for a single run on the existing toggle', () => {
    const single = run()
    const hint = html({ runs: [single], questionHint: true })
    expect(hint).toContain('查看当前进度')
    expect(hint.match(/aria-expanded=/gu)).toHaveLength(1)
    expect(html({ runs: [single] })).not.toContain('查看当前进度')
    const multiHint = html({ runs: [run(), run({ id: 'r2', agentId: 'b' })], questionHint: true })
    expect(multiHint).not.toContain('查看当前进度')
    expect(multiHint).toContain('2 项正在处理')
    expect(multiHint.match(/aria-expanded=/gu)).toHaveLength(1)
  })

  it('counts approval/question/stopping independently without swallowing or double-counting', () => {
    const approvalRun = run({ id: 'r1', agentId: 'a', status: 'waiting', waitReason: 'approval', cancelRequestedAt: '2026-11-22T00:01:00.000Z' })
    const questionRun = run({ id: 'r2', agentId: 'b', status: 'waiting', waitReason: 'user_input' })
    // waitingRuns is the approval+question union in ConversationView; r1 must not count as a question too.
    const union = new Set(['r1'])
    const htmlWithUnion = html({
      runs: [approvalRun, questionRun],
      waitingRuns: union, pendingApprovalRunIds: ['r1'], onStopRun: () => {}, expanded: true
    })
    expect(htmlWithUnion).toContain('2 位助手 · 1 项等待审批 · 1 项等你回答 · 1 项正在停止')
    expect(htmlWithUnion).not.toContain('2 项等你回答')
    expect(item(htmlWithUnion, 'r1')).toContain('正在停止…')
    expect(item(htmlWithUnion, 'r1')).not.toContain('<button')
    expect(item(htmlWithUnion, 'r2')).toContain('等你回答')
    expect(item(htmlWithUnion, 'r2')).not.toContain('<button')

    const openApproval = run({ id: 'r3', agentId: 'a', status: 'waiting', waitReason: 'approval' })
    const openQuestion = run({ id: 'r4', agentId: 'a', status: 'waiting', waitReason: 'user_input' })
    const openHtml = html({
      runs: [openApproval, openQuestion],
      waitingRuns: new Set(['r3', 'r4']), pendingApprovalRunIds: ['r3'], onStopRun: () => {}, expanded: true
    })
    expect(openHtml).toContain('1 项等待审批 · 1 项等你回答')
    expect(openHtml).not.toContain('正在停止')
    expect(openHtml.match(/<button[^>]*aria-label="停止：/gu)).toBeNull()
  })

  it('says parallel only for two distinct running assistants and summarizes queued and approval in expanded details', () => {
    const parallel = html({
      runs: [
        run({ id: 'r1', agentId: 'a' }),
        run({ id: 'r2', agentId: 'b' }),
        run({ id: 'r3', agentId: 'c', status: 'queued', waitReason: null, startedAt: null }),
        run({ id: 'r4', agentId: 'a', status: 'waiting', waitReason: 'approval' })
      ],
      waitingRuns: new Set(['r4']), pendingApprovalRunIds: ['r4'], expanded: true
    })
    expect(parallel).toContain('data-testid="run-progress-summary"')
    expect(parallel).toContain('2 位助手正在并行 · 1 项排队中 · 1 项等待审批')
    expect(parallel.match(/ln-running-status/gu)).toHaveLength(1)
    expect(parallel.match(/aria-expanded=/gu)).toHaveLength(1)
    expect(parallel).not.toContain('%')
    expect(html({ runs: [run({ id: 'r1', agentId: 'a' }), run({ id: 'r2', agentId: 'b' })] }))
      .not.toContain('data-testid="run-progress-summary"')

    const sameAssistant = html({
      runs: [
        run({ id: 'r1', agentId: 'a' }), run({ id: 'r2', agentId: 'a' }),
        run({ id: 'r3', agentId: 'b', status: 'queued', waitReason: null, startedAt: null })
      ],
      expanded: true
    })
    expect(sameAssistant).toContain('2 项执行中 · 1 项排队中')
    expect(sameAssistant).not.toContain('正在并行')

    const notYetRunning = html({
      runs: [run({ id: 'r1', agentId: 'a' }), run({ id: 'r2', agentId: 'b', status: 'waiting', waitReason: 'approval' })],
      waitingRuns: new Set(['r2']), pendingApprovalRunIds: ['r2'], expanded: true
    })
    expect(notYetRunning).not.toContain('正在并行')
    expect(notYetRunning).toContain('1 项执行中 · 1 项等待审批')
  })

  it('tags the single capsule stop with its exact run id and keeps stop for waiting runs without blockers', () => {
    const single = html({ runs: [run({ id: 'only-1', agentId: 'a' })], onStopRun: () => {}, expanded: true })
    const stop = single.match(/<button[^>]*data-testid="stop-current-run"[^>]*>/u)?.[0] ?? ''
    expect(stop).toContain('data-run-id="only-1"')
    expect(single.match(/data-testid="stop-current-run"/gu)).toHaveLength(1)
    const waiting = html({ runs: [run({ id: 'w1', agentId: 'a', status: 'waiting', waitReason: null })], onStopRun: () => {}, expanded: true })
    expect(waiting).toContain('Nova · 等待处理')
    expect(waiting).toContain('data-testid="stop-current-run"')
    expect(waiting).toContain('data-run-id="w1"')
    const withCompleted = html({
      runs: [
        run({ id: 'r1', agentId: 'a' }), run({ id: 'r2', agentId: 'b' }),
        run({ id: 'done', agentId: 'c', status: 'succeeded', endedAt: '2026-11-22T00:00:15.000Z' })
      ],
      expanded: true
    })
    expect(withCompleted).not.toContain('最先完成')
    expect(withCompleted).not.toContain('data-run-id="done"')
  })
})

describe('RunProgress interaction', () => {
  let host: HTMLDivElement
  let root: Root
  beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host) })
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks() })
  const render = (node: ReactElement) => act(async () => { root.render(node) })

  it('toggles controlled expansion, keeps focus on the button and stops the exact run', async () => {
    const onExpandedChange = vi.fn()
    const onStopRun = vi.fn()
    const first = run({ id: 'r1', agentId: 'a' })
    const second = run({ id: 'r2', agentId: 'a' })
    const waiting = run({ id: 'r3', agentId: 'b', status: 'waiting', waitReason: 'approval' })
    const base = props({
      runs: [first, second, waiting],
      waitingRuns: new Set(['r3']),
      pendingApprovalRunIds: ['r3'],
      stoppingRunIds: ['r1'],
      onStopRun, expanded: false, onExpandedChange
    })
    await render(createElement(RunProgress, base))
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.classList.contains('ln-action')).toBe(true)
    expect(host.querySelectorAll('.ln-run-task')).toHaveLength(0)
    toggle.focus()
    act(() => toggle.click())
    expect(onExpandedChange).toHaveBeenCalledWith(true)
    await render(createElement(RunProgress, { ...base, expanded: true }))
    const openToggle = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(openToggle.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(openToggle)
    const panel = document.getElementById(openToggle.getAttribute('aria-controls')!)!
    expect(panel.hidden).toBe(false)
    expect(panel.tabIndex).toBe(-1)
    expect((host.firstElementChild as HTMLElement).tabIndex).toBe(-1)
    expect(host.querySelectorAll('.ln-run-task')).toHaveLength(3)
    const stops = [...host.querySelectorAll<HTMLButtonElement>('button[aria-label^="停止："]')]
    expect(stops).toHaveLength(2)
    expect(stops[0]!.getAttribute('data-run-id')).toBe('r1')
    expect(stops[0]!.disabled).toBe(true)
    expect(stops[1]!.getAttribute('data-run-id')).toBe('r2')
    expect(stops[1]!.disabled).toBe(false)
    act(() => stops[1]!.click())
    expect(onStopRun).toHaveBeenCalledTimes(1)
    expect(onStopRun).toHaveBeenCalledWith(second)
  })

  it('keeps the same toggle and team while tool counts change', async () => {
    const base = props({
      runs: [run({ id: 'r1', agentId: 'a', executionToolCount: 0 }), run({ id: 'r2', agentId: 'b', executionToolCount: 1 })],
      expanded: false
    })
    await render(createElement(RunProgress, base))
    const toggle = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(toggle.textContent).toContain('2 位助手 · 2 项正在处理')
    toggle.focus()
    await render(createElement(RunProgress, {
      ...base,
      runs: [run({ id: 'r1', agentId: 'a', executionToolCount: 7 }), run({ id: 'r2', agentId: 'b', executionToolCount: 0 })]
    }))
    const same = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(same).toBe(toggle)
    expect(document.activeElement).toBe(toggle)
    expect(same.textContent).toContain('2 位助手 · 2 项正在处理')
  })
})
