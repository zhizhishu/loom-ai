import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ActionApprovalView, AgentRunView, RuntimeFailureView, ThreadSnapshot } from '@contracts'
import type { AgentProfile, ConversationItem } from './types'
import { RunActivityHistory, RunActivityLine, RunEventLine, RunningActivity, RunProgress, runActivitySummary } from './RunningActivity'
import { approvalStatusLabel, ConversationView, RunFailure, runRuntimeGuidance } from './ConversationView'

type TestButton = ReactElement<{ onClick?(): void; disabled?: boolean; children?: ReactNode; 'aria-label'?: string }>

function elements(node: ReactNode): ReactElement[] {
  if (!isValidElement(node)) return []
  const children = (node.props as { children?: ReactNode }).children
  return [node, ...Children.toArray(children).flatMap(elements)]
}

function buttons(node: ReactNode): TestButton[] {
  return elements(node).filter((element): element is TestButton => element.type === 'button')
}

// 夹具直接照着 Core 的投影字段写，不另造中间态：失败块与状态行只读这些字段。
const failure = (over: Partial<RuntimeFailureView> = {}): RuntimeFailureView => ({
  runtimeKind: 'claude-code-cli', origin: 'runtime', phase: 'execution',
  code: 'runtime_not_configured', summary: 'Claude Code 还没有可用的模型连接。',
  detail: null, retryable: true, ...over })

const run = (over: Partial<AgentRunView> = {}): AgentRunView => ({
  id: 'r1', threadTurnId: null, conversationId: 'th', agentId: 'a', taskId: null,
  responsibilityKey: 'k', responsibilityGeneration: 0, purpose: '', completionRole: 'required',
  status: 'failed', waitReason: null, cancelRequestedAt: null, cancelReasonCode: null, cancelAcknowledgedAt: null,
  terminalResolutionSource: null, terminalReasonCode: null, failure: null,
  runtimeModel: null, executionEpoch: 0, permissionSemantics: 'core_enforced_v1', invocationKind: 'direct',
  triggerDeliveryGeneration: 0, a2aParentAgentRunId: null, a2aRootAgentRunId: null, a2aDepth: 0,
  executionEvidenceCount: 0, executionEvidenceChangeSequence: 0, hasUnsettledExternalEffects: false,
  workspace: null, startingGitObservation: null, endingGitObservation: null, version: 1,
  createdAt: '2026-11-22T00:00:00.000Z', startedAt: '2026-11-22T00:00:00.000Z',
  endedAt: '2026-11-22T00:39:17.000Z', updatedAt: '2026-11-22T00:39:17.000Z', ...over })

const profile = (over: Partial<AgentProfile> = {}): AgentProfile => ({
  agentId: 'a', displayName: 'Nova', avatarRef: null, accent: null, teamRole: '开发',
  professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
  defaultCapabilities: [], presence: 'present', runtimeConfiguration: null,
  runtimeReadiness: { status: 'runtime_not_configured', blockers: [] },
  memberOrder: 0, version: 1, createdAt: '', updatedAt: '', removedAt: null, ...over })

const snapshot = (over: Partial<ThreadSnapshot> = {}): ThreadSnapshot => ({
  thread: {
    id: 'th', title: 'Actual thread', projectPath: 'C:/work', projectBindingKind: 'directory',
    defaultLeadAgentId: 'a', createdAt: '2026-11-22T00:00:00.000Z'
  },
  messages: [{
    id: 'm1', sequence: 1, authorType: 'user', authorId: 'local_user', authorDisplayName: null,
    body: '你好', withdrawn: false, attachments: [], agentRunId: null, createdAt: '2026-11-22T00:00:00.000Z'
  }],
  members: [{ agentId: 'a', displayName: 'Nova', avatarRef: null, teamRole: '开发', accent: '#000',
    membershipStatus: 'active', leaveRequestedAt: null, profilePresence: 'present', memberOrder: 0,
    isDefaultLead: true, version: 1 }],
  membershipReconciliations: [], tasksEnabled: false, approvals: [], agentRuns: [],
  schemaVersion: 9, throughGlobalSequence: 1, ...over
} as unknown as ThreadSnapshot)

const item: ConversationItem = { id: 'th', title: 'Actual thread', subtitle: '', agentId: 'a',
  threadId: 'th', missionId: null, unread: false, updatedAt: null }

// 授权夹具照着 `ActionApprovalView` 的投影字段写：状态词与结论行只读这些字段。
const approval = (over: Partial<ActionApprovalView> = {}): ActionApprovalView => ({
  id: 'ap1', actionId: 'ac1', actionKind: 'shell.command', actionSummary: '运行 npm test', canonicalInput: {},
  reason: '这条命令会写入工作目录', agentRunId: 'r1', agentId: 'a', adapterKind: 'claude-code-cli',
  nativeMethod: null, requestDigest: null, permissionSemantics: 'core_enforced_v1',
  options: [{ optionId: 'o1', kind: 'allow_once', label: '允许一次', consequence: '只运行这一条命令', nativeResponseDigest: 'd1' }],
  status: 'pending', requestedForUserId: 'local_user', resolvedByType: null, resolvedById: null,
  resolutionCode: null, version: 1, requestedAt: '2026-11-22T00:00:00.000Z', resolvedAt: null, ...over
})

function conversation(over: {
  snapshot?: Partial<ThreadSnapshot>; agents?: AgentProfile[]; error?: string | null
  draft?: string; sending?: boolean; questions?: import('./pi-questions').PiQuestion[]
  onStopRun?(run: AgentRunView): void; stoppingRunIds?: readonly string[]
} = {}) {
  return renderToStaticMarkup(createElement(ConversationView, {
    item, snapshot: snapshot(over.snapshot ?? {}), agents: over.agents ?? [profile()], bundles: [],
    loading: false, sending: over.sending ?? false, draft: over.draft ?? '', files: [],
    error: over.error ?? null, onDraft: () => {}, onFiles: () => {}, onSend: () => {}, onProfile: () => {},
    onArtifact: () => {}, onShowSidebar: () => {}, sidebarHidden: false, onShowWork: () => {},
    inspectorHidden: false, onAttachment: () => {}, onResolveApproval: () => {}, approvalBusy: false,
    onRetryRun: () => {}, onConfigureRuntime: () => {}, questions: over.questions, onAnswerQuestion: async () => {},
    onStopRun: over.onStopRun, stoppingRunIds: over.stoppingRunIds
  }))
}

describe('run activity line (Mikka activityLine)', () => {
  it('states how long the run worked and how it ended', () => {
    expect(runActivitySummary(run({ status: 'succeeded' }))).toBe('工作了 39 分 17 秒')
    expect(runActivitySummary(run({ status: 'failed' }))).toBe('工作了 39 分 17 秒 · 失败')
    expect(runActivitySummary(run({ status: 'cancelled' }))).toBe('工作了 39 分 17 秒 · 已停止')
  })
  it('keeps a terminal run without endedAt at its status label instead of growing with now', () => {
    const first = '2026-11-22T01:00:00.000Z'
    const later = '2026-11-22T03:00:00.000Z'
    expect(runActivitySummary(run({ status: 'succeeded', endedAt: null }), first)).toBe('运行完成')
    expect(runActivitySummary(run({ status: 'failed', endedAt: null }), first)).toBe('运行失败')
    expect(runActivitySummary(run({ status: 'cancelled', endedAt: null }), first)).toBe('已停止')
    expect(runActivitySummary(run({ status: 'failed', endedAt: null }), later)).toBe('运行失败')
    const startedAtLater = runActivitySummary(run({ status: 'succeeded', endedAt: null, startedAt: later, createdAt: later }), first)
    expect(startedAtLater).toBe('运行完成')
  })
  it('reports the line on screen instead of only in the activity dialog', () => {
    const html = renderToStaticMarkup(createElement(RunActivityLine, { run: run({ status: 'failed' }) }))
    expect(html).toContain('ln-run-activity')
    expect(html).toContain('data-state="failed"')
    expect(html).toContain('role="status"')
    expect(html).toContain('工作了 39 分 17 秒 · 失败')
  })
})

describe('running row (Mikka agent-activity working row)', () => {
  it('shows a live loader row with the assistant name while a run is active', () => {
    const html = renderToStaticMarkup(createElement(RunningActivity, { label: 'Nova正在处理' }))
    expect(html).toContain('ln-running-status')
    expect(html).toContain('data-state="working"')
    expect(html).toContain('aria-busy="true"')
    expect(html).toContain('role="status"')
    expect(html).toContain('aria-live="polite"')
    expect(html).toContain('data-size="sm"')
    expect(html).toContain('Nova正在处理')
  })
  it('offers stop for a running row, then leaves the stopped conclusion line', () => {
    const active = conversation({
      snapshot: { agentRuns: [run({ status: 'running', endedAt: null })] },
      onStopRun: () => {}
    })
    expect(active).toContain('aria-label="停止本次运行"')
    expect(active).toContain('>停止</button>')
    const stopping = conversation({
      snapshot: { agentRuns: [run({ status: 'running', endedAt: null })] },
      onStopRun: () => {}, stoppingRunIds: ['r1']
    })
    expect(stopping).toContain('data-state="stopping"')
    expect(stopping).toContain('正在停止…')
    const stopped = conversation({ snapshot: { agentRuns: [run({ status: 'cancelled' })] } })
    expect(stopped).not.toContain('aria-label="停止本次运行"')
    expect(stopped).toContain('>Nova</span><span>已停止</span>')
  })
  it('summarizes multiple assistants with the real blocker first', () => {
    const html = conversation({
      agents: [profile(), profile({ agentId: 'b', displayName: 'Iris' })],
      snapshot: {
        agentRuns: [
          run({ id: 'r1', agentId: 'a', status: 'running', endedAt: null }),
          run({ id: 'r2', agentId: 'b', status: 'waiting', waitReason: 'approval', endedAt: null })
        ],
        approvals: [approval({ id: 'ap1', actionId: 'ac1', agentRunId: 'r2', agentId: 'b' })]
      },
      onStopRun: () => {}
    })
    expect(html).toContain('2 位助手 · 1 项等待审批')
    expect(html).not.toContain('1 项正在处理')
    expect(html).not.toContain('data-testid="stop-current-run"')
  })
  it('keeps a stopping run labeled as stopping while withholding stop for approval', () => {
    const html = conversation({
      snapshot: {
        agentRuns: [run({ status: 'waiting', waitReason: 'approval', endedAt: null, cancelRequestedAt: '2026-11-22T00:01:00.000Z' })],
        approvals: [approval()]
      },
      onStopRun: () => {}
    })
    expect(html).toContain('Nova · 正在停止…')
    expect(html).toContain('data-state="stopping"')
    expect(html).not.toContain('Nova · 等待审批')
    expect(html).not.toContain('data-testid="stop-current-run"')
  })
  it('only suppresses success for the run with a matching, nonempty assistant reply', () => {
    const first = snapshot().messages[0]
    const reply = { ...first, id: 'reply', sequence: 2, authorType: 'agent' as const, body: '完成正文', sourceAgentRunId: 'answered' }
    const html = conversation({ snapshot: {
      messages: [first, reply, { ...reply, id: 'empty', sequence: 3, body: ' ', sourceAgentRunId: 'empty' }],
      agentRuns: [run({ id: 'answered', status: 'succeeded' }), run({ id: 'empty', status: 'succeeded' })]
    } })
    expect(html).toContain('ln-transcript-inner')
    expect(html).not.toContain('ln-message-user-avatar')
    expect(html.match(/data-event-line="runFinished"/g)).toHaveLength(1)
    expect(html).toContain('data-state="succeeded" data-run-id="empty"')
  })
  it('inserts terminal run events into the timed flow as clickable grey lines', () => {
    const first = snapshot().messages[0]
    const later = { ...first, id: 'm2', sequence: 2, body: '后来', createdAt: '2026-11-22T01:00:00.000Z' }
    const html = conversation({ snapshot: {
      messages: [first, later],
      agentRuns: [
        run({ status: 'cancelled', anchorMessageId: 'm1' }),
        run({ id: 'r2', status: 'failed', anchorMessageId: 'm1', endedAt: '2026-11-22T00:40:17.000Z' }),
        run({ id: 'r3', status: 'succeeded', anchorMessageId: 'm1', endedAt: '2026-11-22T00:41:17.000Z' })
      ]
    } })
    expect(html.match(/data-event-line="runFinished"/gu)).toHaveLength(3)
    expect(html).toContain('ln-run-event-line')
    expect(html).toContain('ln-run-event-chip')
    expect(html).toContain('>Nova</button><span>已停止</span>')
    expect(html).toContain('>Nova</button><span>运行失败</span>')
    expect(html).toContain('>Nova</button><span>运行完成</span>')
    expect(html).toContain('aria-label="Nova · 已停止，跳到触发消息"')
    const eventAt = html.indexOf('data-event-line="runFinished"')
    expect(html.indexOf('你好')).toBeLessThan(eventAt)
    expect(eventAt).toBeLessThan(html.indexOf('后来'))
  })
  it('passes the exact run anchor to the event-line jump target and omits it without an anchor', () => {
    const onJump = vi.fn()
    const line = RunEventLine({ run: run({ status: 'cancelled', anchorMessageId: 'm1' }), agentName: 'Nova', onJump })
    const [jump] = buttons(line)
    expect(jump?.props['aria-label']).toBe('Nova · 已停止，跳到触发消息')
    jump?.props.onClick?.()
    expect(onJump).toHaveBeenCalledOnce()
    expect(onJump).toHaveBeenCalledWith('m1')

    const second = RunEventLine({ run: run({ id: 'r2', status: 'succeeded', anchorMessageId: 'm2' }), agentName: 'Nova', onJump })
    buttons(second)[0]?.props.onClick?.()
    expect(onJump).toHaveBeenLastCalledWith('m2')

    expect(buttons(RunEventLine({ run: run({ status: 'cancelled', anchorMessageId: null }), agentName: 'Nova', onJump }))).toHaveLength(0)
    expect(buttons(RunEventLine({ run: run({ status: 'cancelled' }), agentName: 'Nova' }))).toHaveLength(0)
    const anchored = conversation({ snapshot: { agentRuns: [run({ status: 'cancelled', anchorMessageId: 'm1' })] } })
    expect(anchored).toContain('跳到触发消息')
    const unanchored = conversation({ snapshot: { agentRuns: [run({ status: 'cancelled', anchorMessageId: null })] } })
    expect(unanchored).not.toContain('跳到触发消息')
  })
  it('keeps the working row in the transcript and drops it once the run failed', () => {
    expect(conversation({ snapshot: { agentRuns: [run({ status: 'running', endedAt: null })] } }))
      .toContain('Nova正在处理')
    const failed = conversation({ snapshot: { agentRuns: [run()] } })
    expect(failed).not.toContain('Nova正在处理')
    expect(failed).toContain('>Nova</span><span>运行失败</span>')
    const questions: import('./pi-questions').PiQuestion[] = [{
      threadId: 'th', agentRunId: 'r1', executionEpoch: 1, hostInstanceId: 'host', agentId: 'a',
      status: 'waiting_for_user', request: { id: 'question', method: 'select', title: '选哪一个？', options: ['A', 'B'] }
    }]
    const waiting = conversation({ snapshot: { agentRuns: [run({ status: 'running', endedAt: null })] }, questions })
    expect(waiting).toContain('等你回答')
    expect(waiting).toContain('选哪一个？')
    expect(waiting).not.toContain('Nova正在处理')
    const otherThread = conversation({ questions: [{ ...questions[0], threadId: 'other' }] })
    expect(otherThread).not.toContain('选哪一个？')
  })
})

describe('living progress signals', () => {
  const active = run({ status: 'running', endedAt: null, executionEpoch: 3 })
  const progress = (row: AgentRunView) => renderToStaticMarkup(createElement(RunProgress, {
    runs: [row], nameFor: () => 'Nova', waitingRuns: new Set<string>(), pendingApprovalRunIds: [],
    stoppingRunIds: [], expanded: false, onExpandedChange: () => {}
  }))

  it('keeps the standalone fallbacks and the original single-run first paint', () => {
    const working = progress({ ...active, executionToolCount: 4 })
    expect(working).toContain('data-living-state="working"')
    expect(working).toContain('>Nova正在处理</span>')
    expect(working).not.toContain('正在推进第')
    expect(progress({ ...active, status: 'queued' })).toContain('data-living-state="spawning"')
    expect(progress({ ...active, waitReason: 'user_input' })).toContain('data-living-state="blocked"')
  })

  it('shares approval, question and search faces between the header and the running row', () => {
    for (const [row, state] of [
      [{ ...active, waitReason: 'approval' }, 'blocked'],
      [{ ...active, waitReason: 'user_input' }, 'waiting'],
      [{ ...active, inputSummary: 'Tavily web_search' }, 'searching'],
      [{ ...active, status: 'queued' }, 'spawning'],
      [active, 'thinking'],
      [{ ...active, executionToolCount: 2 }, 'working']
    ] as const) {
      const html = conversation({ snapshot: { agentRuns: [row] } })
      expect(html).toContain(`data-live-state="${state}"`)
      expect(html.split('class="ln-running-status"')[1]).toContain(`data-living-state="${state}"`)
      if (state === 'blocked' || state === 'waiting') {
        expect(html.match(/data-testid="avatar-pending-dot"/g)).toHaveLength(2)
        expect(html).not.toContain('avatar-running-dot')
      }
    }
    const blocked = conversation({ snapshot: { agentRuns: [{ ...active, waitReason: 'user_input' }], approvals: [approval()] } })
    expect(blocked).toContain('data-live-state="blocked"')
  })

  it('uses the newest matching run and epoch only; a real text delta supersedes the search', () => {
    const tool = {
      id: 'tool', agentRunId: active.id, executionEpoch: 3, sequence: 1, eventType: 'agent.tool.started',
      kind: 'tool_call', phase: 'started', payload: { item: { tool: 'LIST_DIR' } },
      contentBlobId: null, contentByteCount: 0, isTruncated: false, occurredAt: active.createdAt
    } as const
    const other = { ...tool, executionEpoch: 2, payload: { title: 'edit' } }
    const show = (executionEvidence: ThreadSnapshot['executionEvidence']) => conversation({ snapshot: { agentRuns: [active], executionEvidence } })
    expect(show([tool, other])).toContain('data-live-state="searching"')
    expect(show([{ ...tool, agentRunId: 'other' }, other])).toContain('data-live-state="thinking"')
    expect(show([tool, { ...tool, sequence: 2, payload: { title: 'edit', output: 'grep' } }])).toContain('data-live-state="working"')
    expect(show([tool, { ...tool, sequence: 2, eventType: 'agent.text.delta', kind: 'narration', payload: {} }])).toContain('data-live-state="streaming"')
  })
})

describe('run failure block (Mikka thread-failure)', () => {
  it('leaves the reason, the code, retry and the runtime settings entry after a failed run', () => {
    const html = conversation({ snapshot: { agentRuns: [run({
      failure: failure(), terminalReasonCode: 'runtime_not_configured'
    })] } })
    expect(html).toContain('ln-run-failure')
    expect(html).toContain('role="alert"')
    expect(html).toContain('Claude Code 还没有可用的模型连接。')
    expect(html).toContain('runtime_not_configured')
    expect(html).toContain('重试')
    expect(html).toContain('去配置 AI 引擎')
  })
  it('falls back to the shared run label when Core sent no structured failure', () => {
    const html = renderToStaticMarkup(createElement(RunFailure, {
      run: run({ failure: null, terminalReasonCode: 'runtime_not_configured' }),
      agent: profile({ runtimeConfiguration: null }), sending: false,
      onRetry: () => {}, onConfigure: () => {}
    }))
    expect(html).toContain('尚未配置 AI 引擎')
  })
  it('says the runtime is not configured where the user got stuck', () => {
    expect(runRuntimeGuidance(profile())).toEqual({ available: false, status: '未配置智能体' })
    expect(conversation({ snapshot: { agentRuns: [run({ failure: failure() })] } }))
      .toContain('Nova · 未配置智能体。先配置好 AI 引擎，再重试这次请求。')
  })
  it('keeps the failed lane visible as automatic while its watchdog retry is running', () => {
    const original = run({ automaticRetryEligible: true, failure: failure() })
    const retry = run({ id: 'r2', status: 'running', endedAt: null,
      createdAt: '2026-11-22T00:40:00.000Z', startedAt: '2026-11-22T00:40:00.000Z',
      automaticRetryEligible: true, automaticRetryOrdinal: 2 })
    const html = conversation({ snapshot: { agentRuns: [original, retry] } })
    expect(html).toContain('ln-run-failure')
    expect(html).toContain('自动重试中')
    expect(html).toContain('自动重试最多 3 次，全部失败后才需要手动重试。')
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>自动重试中<\/button>/u)
  })
  it('keeps the settings entry without blaming a runtime that is ready', () => {
    const ready = profile({
      runtimeConfiguration: { adapterKind: 'claude-code-cli', model: { mode: 'runtime_default' },
        permissions: { adapterKind: 'claude-code-cli', schemaVersion: 1, values: {} } },
      runtimeReadiness: { status: 'ready', blockers: [] }
    })
    expect(runRuntimeGuidance(ready)).toEqual({ available: true, status: '可用' })
    const html = conversation({ agents: [ready], snapshot: { agentRuns: [run({ failure: failure() })] } })
    expect(html).not.toContain('未配置智能体')
    expect(html).toContain('去配置 AI 引擎')
  })
  it('treats a configured runtime that cannot launch as unavailable, not as missing', () => {
    expect(runRuntimeGuidance(profile({
      runtimeConfiguration: { adapterKind: 'claude-code-cli', model: { mode: 'runtime_default' },
        permissions: { adapterKind: 'claude-code-cli', schemaVersion: 1, values: {} } },
      runtimeReadiness: { status: 'needs_attention', blockers: [{ code: 'runtime_not_installed', detail: null }] }
    }))).toEqual({ available: false, status: '智能体不可用' })
  })
})

describe('send error copy (Mikka request failed / input preserved / retry)', () => {
  it('says what happened, that the input survived and where to retry', () => {
    const html = conversation({ error: '连接中断', draft: '你好' })
    expect(html).toContain('ln-send-error')
    expect(html).toContain('请求失败，请稍后重试。')
    expect(html).toContain('连接中断')
    expect(html).toContain('你的输入已保留。')
    expect(html).toContain('重试此回复')
  })
  it('does not repeat the same sentence twice when the transport already said it', () => {
    const html = conversation({ error: '请求失败，请稍后重试。' })
    expect(html.match(/请求失败，请稍后重试。/gu)).toHaveLength(1)
    expect(html).toContain('你的输入已保留。')
  })
  it('does not offer a retry that would send nothing', () => {
    expect(conversation({ error: '连接中断' })).toMatch(/<button[^>]*disabled=""[^>]*>重试此回复<\/button>/u)
    expect(conversation({ error: '连接中断', draft: '你好' })).toMatch(/<button(?![^>]*disabled)[^>]*>重试此回复<\/button>/u)
  })
})

describe('approval request (Mikka approval-card)', () => {
  it('names the state instead of leaving the request without one', () => {
    expect(approvalStatusLabel('pending')).toBe('等待你的选择')
    expect(approvalStatusLabel('approved')).toBe('已同意')
    const html = conversation({ snapshot: { approvals: [approval()] } })
    expect(html).toContain('ln-approval-request')
    expect(html).toContain('data-state="pending"')
    expect(html).toContain('等待你的选择')
    expect(html).toContain('允许一次')
  })
  it('keeps a pending approval visible while its run is waiting', () => {
    const html = conversation({ snapshot: {
      agentRuns: [run({ status: 'waiting', waitReason: 'approval', endedAt: null })],
      approvals: [approval()]
    } })
    expect(html).toContain('Nova · 等待审批')
    expect(html).not.toContain('Nova · 等你回答')
    expect(html).not.toContain('data-testid="stop-current-run"')
    expect(html).not.toContain('ln-run-failure')
    expect(html).toContain('ln-approval-request')
    expect(html).toContain('data-state="pending"')
    expect(html).toContain('等待你的选择')
  })
  it.each(['bot_full_permission', 'muse_grant:session', 'scoped_workspace_grant'])('keeps automatic %s receipts out of the composer, not pending requests', resolutionCode => {
    const html = conversation({ snapshot: { approvals: [approval({ id: 'pending' }), approval({
      status: 'approved', resolvedByType: 'system', resolutionCode, resolvedAt: '2026-11-22T00:01:00.000Z'
    })] } })
    expect(html).not.toContain('ln-approval-result')
    expect(html).toContain('ln-approval-request')
    expect(html).toContain('允许一次')
  })
  it('keeps a resolved request as a conclusion line instead of dropping the whole block', () => {
    const html = conversation({ snapshot: { approvals: [approval({
      status: 'approved', resolvedByType: 'user', resolvedById: 'local_user', resolvedAt: '2026-11-22T00:01:00.000Z'
    })] } })
    expect(html).toContain('ln-approval-result')
    expect(html).toContain('运行 npm test')
    expect(html).toContain('已同意')
    expect(html).not.toContain('ln-approval-request')
  })
})

describe('install guide in the failure block (Mikka device copy)', () => {
  const configured = profile({
    runtimeConfiguration: { adapterKind: 'claude-code-cli', model: { mode: 'runtime_default' },
      permissions: { adapterKind: 'claude-code-cli', schemaVersion: 1, values: {} } }
  })
  it('offers the install guide where the run stopped, not only the word unavailable', () => {
    const html = renderToStaticMarkup(createElement(RunFailure, {
      run: run({ failure: failure({ code: 'adapter_installation_missing' }), terminalReasonCode: 'adapter_installation_missing' }),
      agent: configured, sending: false, onRetry: () => {}, onConfigure: () => {},
      onOpenRuntimeSetup: () => {}, platform: 'macos-arm64'
    }))
    expect(html).toContain('ln-run-failure-guide')
    expect(html).toContain('还没装 Agent，怎么装')
    expect(html).toContain('runtime-install-guide')
    expect(html).toContain('curl -fsSL https://claude.ai/install.sh | bash')
  })
  it('does not offer a guide without an adapter to name', () => {
    const html = renderToStaticMarkup(createElement(RunFailure, {
      run: run({ failure: failure() }), agent: profile({ runtimeConfiguration: null }), sending: false,
      onRetry: () => {}, onConfigure: () => {}, onOpenRuntimeSetup: () => {}
    }))
    expect(html).not.toContain('ln-run-failure-guide')
    expect(html).toContain('未配置智能体')
  })
})

describe('activity dialog rows (Mikka activityLine)', () => {
  it('prints how long each run worked, why it failed and how to retry', () => {
    const html = renderToStaticMarkup(createElement(RunActivityHistory, {
      runs: [run({ failure: failure() }), run({ id: 'r2', status: 'running', endedAt: null })],
      agents: [{ agentId: 'a', displayName: 'Nova' }], sending: false, onRetry: () => {}
    }))
    expect(html).toContain('ln-activity-row')
    expect(html).toContain('工作了 39 分 17 秒 · 失败')
    expect(html).toContain('Claude Code 还没有可用的模型连接。')
    expect(html).toContain('自动重试中')
    expect(html).toContain('执行中')
  })
  it('says there is no activity instead of showing an empty list', () => {
    const html = renderToStaticMarkup(createElement(RunActivityHistory, { runs: [], agents: [], onRetry: () => {} }))
    expect(html).toContain('data-slot="empty"')
    expect(html).toContain('当前对话暂无执行活动')
  })
})
