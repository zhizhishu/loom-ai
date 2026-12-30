// @vitest-environment happy-dom
/**
 * 工具行接缝：聊天里的工具行必须走**既有分页 API**（`agentRunExecution.page|changes`，`projection:'blocks'`），
 * 渲染必须复用既有 `ToolActivityGroup`（工具卡不重写）。
 *
 * 这里只 mock 依赖（ThreadClient），断言的是接缝本身：
 * 1. 运行中的 run 自动可见 → 挂载即拿到最后一块（`tailOnly` 的 `limit: 1`），并渲染出既有工具卡；
 * 2. 终态 run 只出「工具调用」折叠行，展开前一次分页读取都不发生（历史是惰性的）；
 * 3. 旧快照（没有证据计数）不出任何工具宿主。
 */
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { AgentRunExecutionBlock, AgentRunExecutionBlockChanges, AgentRunExecutionBlockPage } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { ThreadClientProvider } from '../camp-client'
import { ExecutionToolGroupStateContext } from '../ExecutionToolGroup'
import { ConversationView } from './ConversationView'
import type { ComputerAgentPort } from './host-services'
import type { AgentProfile, ConversationItem, ThreadSnapshot } from './types'

// React 19 的 `act` 需要这个全局声明（与 AgentChart.test.tsx 同一做法）。
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const agent = (agentId: string, displayName: string): AgentProfile =>
  ({ agentId, displayName, avatarRef: null, teamRole: '助手', runtimeConfiguration: null,
    runtimeReadiness: { status: 'runtime_not_configured', blockers: [] } } as unknown as AgentProfile)
const member = (agentId: string, displayName: string) =>
  ({ agentId, displayName, avatarRef: null, teamRole: '助手', profilePresence: 'present', membershipStatus: 'active' })
const nova = agent('a1', 'Nova')

const item = (over: Partial<ConversationItem> = {}): ConversationItem => ({
  id: 'th-1', title: '与 Nova 的对话', subtitle: '', agentId: 'a1', threadId: 'th-1',
  missionId: null, unread: false, updatedAt: null, ...over
})

const run = (over: Record<string, unknown> = {}) => ({
  id: 'run-1', threadId: 'th-1', agentId: 'a1', status: 'running', version: 1, executionEpoch: 1,
  cancelRequestedAt: null, createdAt: '2026-11-27T10:00:00.000Z', startedAt: '2026-11-27T10:00:00.000Z',
  endedAt: null, anchorMessageId: null, failure: null, updatedAt: '2026-11-27T10:00:00.000Z',
  executionEvidenceCount: 0, executionEvidenceChangeSequence: 0, ...over
})

const reply = (over: Record<string, unknown> = {}) => ({
  id: 'm-agent-1', sequence: 2, authorType: 'agent', authorId: 'a1', authorDisplayName: null,
  body: '助手回复正文', withdrawn: false, attachments: [], sourceAgentRunId: 'run-1',
  createdAt: '2026-11-27T10:00:30.000Z', ...over
})

const snapshot = (over: { agentRuns: unknown[]; messages?: unknown[] }): ThreadSnapshot => ({
  schemaVersion: 9, throughGlobalSequence: 1,
  thread: { id: 'th-1', title: '与 Nova 的对话', defaultLeadAgentId: 'a1',
    projectPath: '/repo/app', projectBindingKind: 'directory', version: 1 },
  members: [member('a1', 'Nova')], membershipReconciliations: [], tasksEnabled: false, tasks: [], memberCreations: [],
  messages: over.messages ?? [], messageDeliveries: [], turns: [], agentRuns: over.agentRuns,
  executionEvidence: [], agentRunFileChanges: [], agentRunImages: [], approvals: [],
  contextManifests: [], actions: [], timeline: []
} as unknown as ThreadSnapshot)

/** 一条由既有 `activity.*` 证据折出来的工具块（形状按 `ExecutionWindow.valid` 的硬校验给满）。 */
const toolBlock = (): AgentRunExecutionBlock => ({
  key: 'block-1', kind: 'toolGroup', sequence: 1, lastSequence: 2, changeSequence: 1, toolCount: 1,
  counts: { completed: 1, failed: 0, stopped: 0, recorded: 0, running: 0, waiting: 0 },
  evidence: [{
    id: 'ev-tool-1', agentRunId: 'run-1', executionEpoch: 1, sequence: 2,
    eventType: 'activity.completed', kind: 'tool_call', phase: 'completed',
    payload: { item: { type: 'commandExecution', status: 'completed', command: 'pnpm test', output: 'ok' } },
    contentBlobId: null, contentByteCount: 0, isTruncated: false, occurredAt: '2026-11-27T10:00:05.000Z',
    canonical: {
      operationId: 'op-1', activityDomain: 'tool', semanticKind: 'tool.shell', toolName: 'Bash',
      presentationHint: '工具调用', diffProjection: null,
      phase: 'terminal', outcome: 'succeeded', credibility: 'runtime_structured', coverageLevel: 'fine_grained',
      sourceAuthority: 'runtime', sourceEvidenceIds: ['ev-tool-1'], classifierVersion: 'v1',
      firstEvidenceSequence: 2, lastEvidenceSequence: 2, revision: 1
    }
  }]
} as unknown as AgentRunExecutionBlock)

/** 一条非工具（正文/思考）块：真实 paged 读取里它只是 item，不被折成工具行。 */
const textBlock = (): AgentRunExecutionBlock => ({
  key: 'item:1', kind: 'item', sequence: 1, lastSequence: 1, changeSequence: 1, toolCount: 0,
  counts: { completed: 0, failed: 0, stopped: 0, recorded: 0, running: 0, waiting: 0 },
  evidence: [{
    id: 'ev-text-1', agentRunId: 'run-1', executionEpoch: 1, sequence: 1,
    eventType: 'agent.text.block', kind: 'narration', phase: 'completed',
    payload: { text: '正文', status: 'completed' },
    contentBlobId: null, contentByteCount: 0, isTruncated: false, occurredAt: '2026-11-27T10:00:05.000Z',
    canonical: null
  }]
} as unknown as AgentRunExecutionBlock)

/** 同一块但读的是文件：聊天里点文件名会走既有预览入口（没有预览端口时必须报错，不能吞）。 */
const fileBlock = (): AgentRunExecutionBlock => ({
  key: 'block-1', kind: 'toolGroup', sequence: 1, lastSequence: 2, changeSequence: 1, toolCount: 1,
  counts: { completed: 1, failed: 0, stopped: 0, recorded: 0, running: 0, waiting: 0 },
  evidence: [{
    id: 'ev-file-1', agentRunId: 'run-1', executionEpoch: 1, sequence: 2,
    eventType: 'runtime.action', kind: 'tool_call', phase: 'completed',
    payload: {
      runtimeFileOperation: { schemaVersion: 2, status: 'available', operationKind: 'read', path: 'src/app.ts' }
    },
    contentBlobId: null, contentByteCount: 0, isTruncated: false, occurredAt: '2026-11-27T10:00:05.000Z',
    canonical: {
      operationId: 'op-file-1', activityDomain: 'file', semanticKind: 'file.read', toolName: 'Read',
      presentationHint: '阅读文件', diffProjection: null,
      phase: 'terminal', outcome: 'succeeded', credibility: 'runtime_structured', coverageLevel: 'fine_grained',
      sourceAuthority: 'runtime', sourceEvidenceIds: ['ev-file-1'], classifierVersion: 'v1',
      firstEvidenceSequence: 2, lastEvidenceSequence: 2, revision: 1
    }
  }]
} as unknown as AgentRunExecutionBlock)

const blockPage = (blocks: AgentRunExecutionBlock[]): AgentRunExecutionBlockPage => ({
  schemaVersion: 3, threadId: 'th-1', agentRunId: 'run-1',
  requestedBeforeSequence: null, requestedAfterSequence: null, nextBeforeSequence: null, nextAfterSequence: null,
  throughSequence: 3, throughChangeSequence: 1, hasMore: false, blocks, activeBlocks: []
} as unknown as AgentRunExecutionBlockPage)

const changesPage = (): AgentRunExecutionBlockChanges => ({
  schemaVersion: 3, threadId: 'th-1', agentRunId: 'run-1',
  requestedAfterChangeSequence: 1, nextAfterChangeSequence: 1, throughSequence: 3, throughChangeSequence: 1,
  hasMore: false, blocks: [], refreshedBlocks: []
} as unknown as AgentRunExecutionBlockChanges)

function fakeClient(blocks: AgentRunExecutionBlock[] = [toolBlock()]) {
  const request = vi.fn(async (method: string, params?: unknown) => {
    const record = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>
    if (method === 'agentRunExecution.page') {
      if (typeof record.groupSequence === 'number') {
        return {
          schemaVersion: 3, threadId: 'th-1', agentRunId: 'run-1', groupSequence: record.groupSequence,
          requestedBeforeSequence: null, requestedAfterSequence: null, nextBeforeSequence: null, nextAfterSequence: null,
          throughSequence: 3, throughChangeSequence: 1, hasMore: false,
          evidence: blocks.flatMap(block => block.evidence)
        }
      }
      return blockPage(blocks)
    }
    if (method === 'agentRunExecution.changes') {
      if (typeof record.groupSequence === 'number') {
        return {
          schemaVersion: 3, threadId: 'th-1', agentRunId: 'run-1',
          requestedAfterChangeSequence: 1, nextAfterChangeSequence: 1, throughSequence: 3, throughChangeSequence: 1,
          hasMore: false, evidence: []
        }
      }
      return changesPage()
    }
    return null
  })
  return { client: { request } as unknown as ThreadClient, request }
}

/** 工具宿主挂在既有 provider 上（`children` 是它必填的 prop，用 JSX 才满足 @types/react）。 */
const view = (client: ThreadClient, thread: ThreadSnapshot, expandedGroups: string[] = []): ReactElement =>
  <ThreadClientProvider client={client}>
    <ExecutionToolGroupStateContext.Provider value={{ expanded: new Set(expandedGroups), change: () => undefined }}>
      <ConversationView
        item={item()} snapshot={thread} agents={[nova]} bundles={[]} loading={false} sending={false}
        draft="" files={[]} error={null} onDraft={() => {}} onFiles={() => {}} onSend={() => {}} onProfile={() => {}}
        onArtifact={() => {}} onShowSidebar={() => {}} sidebarHidden={false} onShowWork={() => {}} inspectorHidden={false}
        onAttachment={() => {}} onResolveApproval={() => {}} approvalBusy={false}/>
    </ExecutionToolGroupStateContext.Provider>
  </ThreadClientProvider>

interface Mounted {
  host: HTMLElement
  /** 用新的 props 重渲染（同一根、同一组件树），用来打「新快照对象」的刷新。 */
  rerender(next: ReactElement): Promise<void>
  unmount(): void
}

async function render(element: ReactElement): Promise<Mounted> {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(element) })
  // `useExecutionWindow` 的首读发生在下一帧（没有 drawer 宿主就直接读），多跑两拍把响应落下来。
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)) })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)) })
  return { host, rerender: async next => { await act(async () => { root.render(next) }) }, unmount: () => act(() => root.unmount()) }
}

const executionReads = (request: ReturnType<typeof fakeClient>['request']): unknown[][] =>
  request.mock.calls.filter(call => String(call[0]).startsWith('agentRunExecution.'))

describe('composer controls follow a single assistant, never a group lead', () => {
  it('drops old menus on thread changes; no duplicated permission controls or group writes', async () => {
    const { client, request } = fakeClient()
    const modeStatus = vi.fn(async (assistantId: string) => ({ assistantId, mode: 'ask' as const }))
    const setMode = vi.fn(), saved = vi.fn()
    const port = { modeStatus, setMode } as unknown as ComputerAgentPort
    const agents = [nova, agent('a2', 'Luna')]
    const screen = (ids: string[], threadId = ids.join('-'), loadedId = threadId) => {
      const thread = snapshot({ agentRuns: [] })
      const state = { ...thread, thread: { ...thread.thread, id: loadedId, defaultLeadAgentId: ids[0] },
        members: ids.map(id => member(id, id === 'a1' ? 'Nova' : 'Luna')) } as unknown as ThreadSnapshot
      return <ThreadClientProvider client={client}><ConversationView client={client} item={item({ id: threadId, threadId, agentId: ids[0] })}
        snapshot={state} agents={agents} bundles={[]} loading={false} sending={false} computerAgents={port}
        onRuntimeSaved={saved} onModelCatalogRetry={vi.fn()} draft={ids.length > 1 ? '@Luna' : ''} files={[]}
        error={null} onDraft={vi.fn()} onFiles={vi.fn()} onSend={vi.fn()} onProfile={vi.fn()} onArtifact={vi.fn()}
        onShowSidebar={vi.fn()} sidebarHidden={false} onShowWork={vi.fn()} inspectorHidden={false}
        onAttachment={vi.fn()} onResolveApproval={vi.fn()} approvalBusy={false}/></ThreadClientProvider>
    }
    const { host, rerender, unmount } = await render(screen(['a1']))
    const expectToolbar = (single: boolean) => {
      expect(host.querySelectorAll('[data-testid="composer-model"]')).toHaveLength(single ? 1 : 0)
      expect(host.querySelectorAll('[data-testid="composer-thinking"]')).toHaveLength(single ? 1 : 0)
      expect(host.querySelector('.ln-composer-footer .ln-permission-chip')).toBeNull()
      expect(host.querySelectorAll('.ln-send-button')).toHaveLength(1)
    }
    try {
      for (const id of ['a1', 'a2', 'a1', 'a2', 'a1']) { await rerender(screen([id])); expectToolbar(true) }
      expect(modeStatus).not.toHaveBeenCalled()
      await act(async () => { host.querySelector('[data-testid="composer-model"]')!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 })) })
      expect(modeStatus).toHaveBeenCalledWith('a1')
      expect(document.querySelector('[role="menu"]')?.textContent).toContain('需审批')
      await rerender(screen(['a1'], 'new-thread-for-same-assistant'))
      expectToolbar(true)
      expect(document.querySelector('[role="menu"]')).toBeNull()
      await rerender(screen(['a1'], 'group', 'a1'))
      expectToolbar(false)
      expect(document.querySelector('[role="menu"]')).toBeNull()
      await rerender(screen(['a1', 'a2'], 'group'))
      expectToolbar(false)
      expect(host.querySelector('[aria-label="提及助手"]')).not.toBeNull()
      expect(modeStatus).toHaveBeenCalledTimes(1)
      expect(setMode).not.toHaveBeenCalled()
      expect(saved).not.toHaveBeenCalled()
      expect(request.mock.calls.some(([name]) => name === 'members.runtime.set')).toBe(false)
      await rerender(screen(['a2']))
      expectToolbar(true)
    } finally { unmount() }
  })
})

describe('chat tool rows reuse the existing paged execution API', () => {
  it('运行中的 run 自动可见：tailOnly 读最后一块并渲染既有 ToolActivityGroup', async () => {
    const { client, request } = fakeClient()
    const { host, unmount } = await render(view(client, snapshot({ agentRuns: [run()], messages: [reply()] })))

    const reads = executionReads(request)
    expect(reads[0]).toEqual(['agentRunExecution.page', expect.objectContaining({
      threadId: 'th-1', agentRunId: 'run-1', beforeSequence: null, limit: 1, projection: 'blocks'
    })])
    // 首读只有一页（tailOnly），没有把整条历史拉进来。
    expect(reads.filter(call => call[0] === 'agentRunExecution.page')).toHaveLength(1)
    expect(host.querySelector('[data-slot="run-tools"]')).not.toBeNull()
    // 真正复用的是既有工具组组件（它自己的 details/summary 与状态类名）。
    expect(host.querySelector('.tool-activity-group')).not.toBeNull()
    expect(host.querySelectorAll('.tool-activity-group')).toHaveLength(1)
    // 只挂一处：工具行在该 run 的助手回复里。
    const article = host.querySelector('article[data-message-id="m-agent-1"]')
    expect(article?.querySelector('.tool-activity-group')).not.toBeNull()
    expect(host.querySelector('[data-slot="thinking-shell"]')).toBeNull()
    unmount()
  })

  it('终态 run 只出「工具调用」一行，展开前一次分页读取都不发生', async () => {
    const { client, request } = fakeClient()
    const { host, unmount } = await render(view(client, snapshot({
      agentRuns: [run({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z', executionEvidenceCount: 2 })]
    })))

    const shell = host.querySelector('[data-slot="run-tools-shell"]')
    expect(shell).not.toBeNull()
    const toggle = shell?.querySelector<HTMLButtonElement>('button.ln-chat-tools-toggle')
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    // 收起的一行就是全部事实：状态字形 + 「工具调用」 + 总耗时。
    expect(toggle?.textContent).toContain('工具调用')
    expect(toggle?.textContent).toContain('1 分 0 秒')
    // aria-controls 指向的正文此刻是隐藏的（也就没有读过分页 API）。
    const bodyId = toggle?.getAttribute('aria-controls') ?? ''
    expect(bodyId).not.toBe('')
    expect(document.getElementById(bodyId)?.hasAttribute('hidden')).toBe(true)
    expect(executionReads(request)).toHaveLength(0)
    expect(host.querySelector('.tool-activity-group')).toBeNull()
    unmount()
  })

  it('点开这一行才读分页 API 并挂既有工具组（组自己仍是一行、默认收起），再点收起', async () => {
    const { client, request } = fakeClient()
    const { host, unmount } = await render(view(client, snapshot({
      agentRuns: [run({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z', executionEvidenceCount: 2 })]
    })))
    const toggle = host.querySelector<HTMLButtonElement>('button.ln-chat-tools-toggle')
    expect(toggle).not.toBeNull()
    await act(async () => { toggle?.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 120)) })

    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    expect(document.getElementById(toggle?.getAttribute('aria-controls') ?? '')?.hasAttribute('hidden')).toBe(false)
    expect(executionReads(request).length).toBeGreaterThan(0)
    // 工具组还是既有组件：一行「已完成 1 个步骤」，默认收起，点它才展开逐条工具行。
    const group = host.querySelector<HTMLDetailsElement>('details.tool-activity-group')
    expect(group).not.toBeNull()
    expect(group?.hasAttribute('open')).toBe(false)
    expect(group?.querySelector('summary')?.textContent).toContain('已完成 1 个步骤')

    await act(async () => { toggle?.click() })
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    // 展开过一次后正文常驻（收起动画要内容），但再次隐藏并保持已有读取。
    expect(document.getElementById(toggle?.getAttribute('aria-controls') ?? '')?.hasAttribute('hidden')).toBe(true)
    expect(host.querySelector('.tool-activity-group')).not.toBeNull()
    unmount()
  })

  it('组仍由既有上下文开合：展开后逐条工具行出现，收起后消失', async () => {
    const { client } = fakeClient()
    const thread = snapshot({
      agentRuns: [run({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z', executionEvidenceCount: 2 })]
    })
    const mounted = await render(view(client, thread, ['run-1:block:block-1']))
    // 宿主自己还是收起的（读者没点过），先点开它。
    await act(async () => { mounted.host.querySelector<HTMLButtonElement>('button.ln-chat-tools-toggle')?.click() })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 120)) })
    expect(mounted.host.querySelector('.tool-group-items')).not.toBeNull()

    await mounted.rerender(view(client, thread, []))
    expect(mounted.host.querySelector('.tool-group-items')).toBeNull()
    mounted.unmount()
  })

  it('运行中只显示摘要，run 收尾后保持折叠（读者没动过这一行）', async () => {
    const { client } = fakeClient()
    const mounted = await render(view(client, snapshot({ agentRuns: [run()], messages: [reply()] })))
    const toggle = mounted.host.querySelector<HTMLButtonElement>('button.ln-chat-tools-toggle')
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById(toggle!.getAttribute('aria-controls')!)?.hidden).toBe(true)
    expect(mounted.host.querySelector('.tool-activity-group')).not.toBeNull()

    await mounted.rerender(view(client, snapshot({
      agentRuns: [run({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z', executionEvidenceCount: 1 })],
      messages: [reply()]
    })))
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById(toggle?.getAttribute('aria-controls') ?? '')?.hasAttribute('hidden')).toBe(true)
    expect(mounted.host.querySelector('.tool-activity-group')).not.toBeNull()
    mounted.unmount()
  })

  it('读者自己点过之后就以读者的选择为准：收尾也不抢回去', async () => {
    const { client } = fakeClient()
    const mounted = await render(view(client, snapshot({ agentRuns: [run()], messages: [reply()] })))
    const toggle = mounted.host.querySelector<HTMLButtonElement>('button.ln-chat-tools-toggle')
    // 收起是默认状态；用户主动展开后，不能在收尾时再夺走。
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    await act(async () => { toggle?.click() })
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')

    await mounted.rerender(view(client, snapshot({
      agentRuns: [run({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z', executionEvidenceCount: 1 })],
      messages: [reply()]
    })))
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    mounted.unmount()
  })

  it('旧快照没有证据计数：不出工具宿主也不读分页 API', async () => {
    const { client, request } = fakeClient()
    const { host, unmount } = await render(view(client, snapshot({
      agentRuns: [run({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z', executionEvidenceCount: undefined })]
    })))

    expect(host.querySelector('[data-slot="run-tools-shell"]')).toBeNull()
    expect(host.querySelector('[data-slot="run-tools"]')).toBeNull()
    expect(host.querySelector('[data-slot="thinking-shell"]')).toBeNull()
    expect(executionReads(request)).toHaveLength(0)
    unmount()
  })

  it('运行中读到的只有非工具（正文/思考）块：不出壳，也不出现「工具调用」', async () => {
    const { client, request } = fakeClient([textBlock()])
    const { host, unmount } = await render(view(client, snapshot({ agentRuns: [run()], messages: [reply()] })))

    expect(executionReads(request).filter(call => call[0] === 'agentRunExecution.page')).toHaveLength(1)
    expect(host.querySelector('[data-slot="run-tools-shell"]')).toBeNull()
    expect(host.querySelector('[data-slot="run-tools"]')).toBeNull()
    expect(host.textContent).not.toContain('工具调用')
    unmount()
  })

  it('相同全局序号、但全新的快照对象也会刷新工具尾部（内存里的正文/证据更新不一定推进序号）', async () => {
    const { client, request } = fakeClient()
    const first = snapshot({ agentRuns: [run()], messages: [reply()] })
    const mounted = await render(view(client, first))
    const changes = (): number => executionReads(request).filter(call => call[0] === 'agentRunExecution.changes').length
    expect(changes()).toBe(0)
    // hook 每次重读都产出新对象；这里全局序号一样，只换对象身份。
    const refreshed = snapshot({ agentRuns: [run()], messages: [reply()] })
    expect(refreshed.throughGlobalSequence).toBe(first.throughGlobalSequence)
    expect(refreshed).not.toBe(first)
    await mounted.rerender(view(client, refreshed))
    // 尾部窗口的刷新是 300ms 防抖，等它落地。
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 360)) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 40)) })
    expect(changes()).toBe(1)
    mounted.unmount()
  })

  it('文件预览失败不吞：聊天自己出一行可见错误', async () => {
    const { client } = fakeClient([fileBlock()])
    const { host, unmount } = await render(view(
      client,
      snapshot({ agentRuns: [run()], messages: [reply()] }),
      // 展开这一组（既有工具组的展开状态本来就可以由外部上下文托管）。
      ['run-1:block:block-1']
    ))
    const link = host.querySelector<HTMLButtonElement>('button.tool-file-link')
    expect(link?.textContent).toBe('app.ts')
    await act(async () => { link?.click() })
    const error = host.querySelector('[data-slot="run-tools-file-error"]')
    expect(error).not.toBeNull()
    // 稳定公开文案（不暴露宿主细节），并且能被用户关掉。
    expect(error?.textContent).toContain('无法打开该文件')
    unmount()
  })
})
