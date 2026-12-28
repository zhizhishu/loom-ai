// @vitest-environment happy-dom
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { LoomArtifact, LoomCandidate, MissionRecord } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { ThreadClientProvider } from '../camp-client'
import { ExecutionToolGroupStateContext } from '../ExecutionToolGroup'
import type { AgentProfile, ConversationItem, ThreadSnapshot, WorkBundle } from './types'
import type { OutgoingSend } from './outgoing-sends'
import { ConversationView } from './ConversationView'

// React 19 的 `act` 需要这个全局声明（与 ConversationView.run-tools.test.tsx 同一做法）。
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const agent = (agentId: string, displayName: string): AgentProfile =>
  ({ agentId, displayName, avatarRef: null, teamRole: '助手', runtimeConfiguration: null,
    runtimeReadiness: { status: 'runtime_not_configured', blockers: [] } } as unknown as AgentProfile)
const member = (agentId: string, displayName: string) =>
  ({ agentId, displayName, avatarRef: null, teamRole: '助手', profilePresence: 'present', membershipStatus: 'active' })
const nova = agent('a1', 'Nova')
const iris = agent('a2', 'Iris')

const snapshot = (title: string, members: ReturnType<typeof member>[], over: Record<string, unknown> = {}): ThreadSnapshot => ({
  schemaVersion: 9,
  throughGlobalSequence: 1,
  thread: {
    id: 'th-1', title, defaultLeadAgentId: members[0]?.agentId ?? null,
    projectPath: '/repo/app', projectBindingKind: 'directory', version: 1
  },
  members,
  membershipReconciliations: [], tasksEnabled: false, tasks: [], memberCreations: [],
  messages: [], messageDeliveries: [], turns: [], agentRuns: [], executionEvidence: [],
  agentRunFileChanges: [], agentRunImages: [], approvals: [], contextManifests: [], actions: [], timeline: [],
  ...over
} as unknown as ThreadSnapshot)

const item = (over: Partial<ConversationItem> = {}): ConversationItem => ({
  id: 'th-1', title: '发版群', subtitle: '', agentId: 'a1', threadId: 'th-1',
  missionId: null, unread: false, updatedAt: null, ...over
})

const artifact = (over: Partial<LoomArtifact>): LoomArtifact => ({
  artifactId: 'a1', planId: 'p1', taskId: 't1', agentRunId: 'r1',
  relativePath: 'out/report.md', sha256: 's', sizeBytes: 2048, contentType: null,
  creatorId: 'host', createdAt: '2026-11-26T10:00:00.000Z', ...over
})

const bundleWith = (threadId: string | null, artifacts: LoomArtifact[]): WorkBundle => ({
  mission: { missionId: 'm1', title: '发版', threadId } as unknown as MissionRecord,
  plan: null, tasks: [], candidates: [] as LoomCandidate[], artifacts, reviews: [], verifications: []
})

/** `sequence` 按线程真实单调递增传入，不用默认值掩盖回填场景。 */
const message = (sequence: number, over: Record<string, unknown> = {}) => ({
  id: 'm-1', sequence, authorType: 'agent', authorId: 'a1', authorDisplayName: null,
  body: '助手回复', withdrawn: false, attachments: [], sourceAgentRunId: null,
  createdAt: '2026-11-27T10:00:30.000Z', version: 1, ...over
})

const run = (over: Record<string, unknown> = {}) => ({
  id: 'run-1', threadId: 'th-1', agentId: 'a1', status: 'succeeded', version: 1, executionEpoch: 1,
  cancelRequestedAt: null, createdAt: '2026-11-27T10:00:00.000Z', startedAt: '2026-11-27T10:00:00.000Z',
  endedAt: '2026-11-27T10:01:00.000Z', anchorMessageId: null, failure: null,
  executionEvidenceCount: 0, executionEvidenceChangeSequence: 0, ...over
})

type ViewProps = Parameters<typeof ConversationView>[0]
const baseProps = (thread: ThreadSnapshot, bundles: WorkBundle[] = [], over: Partial<ViewProps> = {}): ViewProps => ({
  item: item(), snapshot: thread, agents: [nova, iris], bundles, loading: false, sending: false,
  draft: '', files: [], error: null, onDraft: () => {}, onFiles: () => {}, onSend: () => {}, onProfile: () => {},
  onArtifact: () => {}, onShowSidebar: () => {}, sidebarHidden: false, onShowWork: () => {}, inspectorHidden: false,
  onAttachment: () => {}, onResolveApproval: () => {}, approvalBusy: false, onMembers: () => {}, onWorkspaceManager: () => {},
  ...over
})

function fakeClient() {
  const request = vi.fn(async (method: string, args: { threadId: string; agentRunId: string; beforeSequence?: number; afterSequence?: number; afterChangeSequence?: number }) => {
    if (method === 'preferences.tasks.get') return { enabled: false, headsUpAfterSequence: 0, observedThroughChangeSequence: 0 }
    const identity = { schemaVersion: 3, threadId: args.threadId, agentRunId: args.agentRunId,
      throughSequence: 0, throughChangeSequence: 0, hasMore: false, blocks: [] }
    if (method === 'agentRunExecution.page') return { ...identity, activeBlocks: [],
      requestedBeforeSequence: args.beforeSequence ?? null, requestedAfterSequence: args.afterSequence ?? null,
      nextBeforeSequence: null, nextAfterSequence: null }
    if (method === 'agentRunExecution.changes') return { ...identity, refreshedBlocks: [],
      requestedAfterChangeSequence: args.afterChangeSequence, nextAfterChangeSequence: null }
    throw new Error('Unexpected test request: ' + method)
  })
  return { client: { request } as unknown as ThreadClient, request }
}

const view = (client: ThreadClient, thread: ThreadSnapshot, bundles: WorkBundle[] = [], over: Partial<ViewProps> = {}): ReactElement =>
  <ThreadClientProvider client={client}>
    <ExecutionToolGroupStateContext.Provider value={{ expanded: new Set(), change: () => undefined }}>
      <ConversationView {...baseProps(thread, bundles, over)} client={client}/>
    </ExecutionToolGroupStateContext.Provider>
  </ThreadClientProvider>

interface Mounted {
  host: HTMLElement
  rerender(next: ReactElement): Promise<void>
  unmount(): Promise<void>
}

async function render(element: ReactElement): Promise<Mounted> {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(element) })
  return {
    host,
    rerender: async next => {
      await act(async () => { root.render(next) })
    },
    unmount: async () => {
      await act(async () => { root.unmount() })
      host.remove()
    }
  }
}

const focus = async (element: HTMLElement): Promise<void> => {
  await act(async () => { element.focus() })
}

const press = async (target: HTMLElement, key: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  await act(async () => { target.dispatchEvent(event) })
  return event
}

const click = async (target: HTMLElement): Promise<void> => {
  await act(async () => { target.click() })
}

const tabsOf = (host: HTMLElement): [HTMLElement, HTMLElement] =>
  Array.from(host.querySelectorAll<HTMLElement>('[role="tab"]')) as [HTMLElement, HTMLElement]

const groupThread = () => snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')])
const resultBundles = () => [bundleWith('th-1', [artifact({})])]
const logOf = (host: HTMLElement): HTMLElement => host.querySelector<HTMLElement>('[data-slot="chat-announcer"]') as HTMLElement

describe('聊天/成果 tabs', () => {
  it('connects tabs to persistent named tabpanels with one roving tab stop', async () => {
    const { client } = fakeClient()
    const screen = await render(view(client, groupThread(), resultBundles()))
    try {
      const tabs = tabsOf(screen.host)
      expect(tabs.map(tab => tab.textContent)).toEqual(['聊天', '成果'])
      const [chatTab, resultsTab] = tabs
      expect(chatTab.id).not.toBe('')
      expect(resultsTab.id).not.toBe('')
      expect(chatTab.id).not.toBe(resultsTab.id)
      expect(chatTab.getAttribute('aria-selected')).toBe('true')
      expect(resultsTab.getAttribute('aria-selected')).toBe('false')
      expect(chatTab.tabIndex).toBe(0)
      expect(resultsTab.tabIndex).toBe(-1)
      expect(screen.host.querySelectorAll('[role="tablist"]')).toHaveLength(1)

      const chatPanel = document.getElementById(chatTab.getAttribute('aria-controls') ?? '')
      const resultsPanel = document.getElementById(resultsTab.getAttribute('aria-controls') ?? '')
      expect(chatPanel?.isConnected).toBe(true)
      expect(resultsPanel?.isConnected).toBe(true)
      expect(chatPanel?.getAttribute('role')).toBe('tabpanel')
      expect(chatPanel?.tabIndex).toBe(0)
      expect(resultsPanel?.getAttribute('role')).toBe('tabpanel')
      expect(chatPanel?.getAttribute('aria-labelledby')).toBe(chatTab.id)
      expect(resultsPanel?.getAttribute('aria-labelledby')).toBe(resultsTab.id)
      expect(chatPanel?.classList.contains('ln-transcript')).toBe(true)
      expect(resultsPanel?.classList.contains('ln-results')).toBe(true)
      expect(chatPanel?.hidden).toBe(false)
      expect(resultsPanel?.hidden).toBe(true)
      expect(screen.host.querySelector('.ln-result-group')).toBeNull()
    } finally {
      await screen.unmount()
    }
  })

  it('keeps the no-tabs state unchanged when this thread has no results', async () => {
    const { client } = fakeClient()
    const screen = await render(view(client, groupThread(), [bundleWith('th-2', [artifact({})])]))
    try {
      expect(screen.host.querySelectorAll('[role="tablist"]')).toHaveLength(0)
      expect(screen.host.querySelectorAll('[role="tab"]')).toHaveLength(0)
      expect(screen.host.querySelectorAll('[role="tabpanel"]')).toHaveLength(0)
      const transcript = screen.host.querySelector('.ln-transcript') as HTMLElement
      expect(transcript.hidden).toBe(false)
      expect(transcript.hasAttribute('id')).toBe(false)
      expect(screen.host.querySelector('.ln-results')).toBeNull()
      expect(screen.host.querySelector('.ln-composer')).not.toBeNull()
    } finally {
      await screen.unmount()
    }
  })

  it('handles two-tab keys with wrapping, Home/End and click parity while keeping panel DOM stable', async () => {
    const { client } = fakeClient()
    const thread = snapshot('发版群', [member('a1', 'Nova')], {
      messages: [message(1, { id: 'm-chat', body: '聊天正文不应在成果段挂载' })]
    })
    const screen = await render(view(client, thread, resultBundles()))
    try {
      const [chatTab, resultsTab] = tabsOf(screen.host)
      const chatPanel = document.getElementById(chatTab.getAttribute('aria-controls') ?? '') as HTMLElement
      const resultsPanel = document.getElementById(resultsTab.getAttribute('aria-controls') ?? '') as HTMLElement
      await focus(chatTab)

      const right = await press(chatTab, 'ArrowRight')
      expect(right.defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(resultsTab)
      expect(resultsTab.getAttribute('aria-selected')).toBe('true')
      expect(resultsTab.tabIndex).toBe(0)
      expect(chatTab.getAttribute('aria-selected')).toBe('false')
      expect(chatTab.tabIndex).toBe(-1)
      expect(document.getElementById(resultsTab.getAttribute('aria-controls') ?? '')).toBe(resultsPanel)
      expect(document.getElementById(chatTab.getAttribute('aria-controls') ?? '')).toBe(chatPanel)
      expect(resultsPanel.hidden).toBe(false)
      expect(chatPanel.hidden).toBe(true)
      expect(screen.host.querySelector('.ln-result-group')).not.toBeNull()
      expect(chatPanel.textContent).not.toContain('聊天正文不应在成果段挂载')
      expect(screen.host.textContent).not.toContain('聊天正文不应在成果段挂载')

      await press(resultsTab, 'ArrowRight')
      expect(document.activeElement).toBe(chatTab)
      expect(chatPanel.hidden).toBe(false)
      expect(resultsPanel.hidden).toBe(true)
      expect(chatPanel.textContent).toContain('聊天正文不应在成果段挂载')

      await press(chatTab, 'ArrowLeft')
      expect(document.activeElement).toBe(resultsTab)
      expect(resultsPanel.hidden).toBe(false)

      await press(resultsTab, 'Home')
      expect(document.activeElement).toBe(chatTab)
      expect(chatPanel.hidden).toBe(false)

      await press(chatTab, 'End')
      expect(document.activeElement).toBe(resultsTab)
      expect(resultsPanel.hidden).toBe(false)

      await click(chatTab)
      expect(chatTab.getAttribute('aria-selected')).toBe('true')
      expect(chatPanel.hidden).toBe(false)
      await click(resultsTab)
      expect(resultsTab.getAttribute('aria-selected')).toBe('true')
      expect(resultsPanel.hidden).toBe(false)

      const modified = await press(resultsTab, 'ArrowRight', { ctrlKey: true })
      expect(modified.defaultPrevented).toBe(false)
      expect(resultsTab.getAttribute('aria-selected')).toBe('true')
    } finally {
      await screen.unmount()
    }
  })

  it('falls back to chat when the last result disappears and does not jump back when results return', async () => {
    const { client } = fakeClient()
    const thread = snapshot('发版群', [member('a1', 'Nova')], {
      messages: [message(1, { id: 'm-keep', body: '仍在聊天里的消息' })]
    })
    const screen = await render(view(client, thread, resultBundles()))
    try {
      const [, resultsTab] = tabsOf(screen.host)
      await click(resultsTab)
      expect(resultsTab.getAttribute('aria-selected')).toBe('true')
      const resultsPanel = document.getElementById(resultsTab.getAttribute('aria-controls') ?? '') as HTMLElement
      expect(resultsPanel.hidden).toBe(false)

      await screen.rerender(view(client, thread, []))
      expect(screen.host.querySelector('[role="tablist"]')).toBeNull()
      expect(screen.host.querySelectorAll('[role="tab"]')).toHaveLength(0)
      expect(screen.host.querySelectorAll('[role="tabpanel"]')).toHaveLength(0)
      expect(screen.host.querySelector('.ln-results')).toBeNull()
      const transcript = screen.host.querySelector('.ln-transcript') as HTMLElement
      expect(transcript.hidden).toBe(false)
      expect(transcript.textContent).toContain('仍在聊天里的消息')
      expect(screen.host.querySelector('.ln-composer')).not.toBeNull()

      await screen.rerender(view(client, thread, resultBundles()))
      const [chatTab, nextResultsTab] = tabsOf(screen.host)
      expect(chatTab.getAttribute('aria-selected')).toBe('true')
      expect(nextResultsTab.getAttribute('aria-selected')).toBe('false')
      expect(screen.host.querySelector<HTMLElement>('.ln-transcript')?.hidden).toBe(false)
      expect(screen.host.querySelector<HTMLElement>('.ln-results')?.hidden).toBe(true)
      await focus(chatTab)
      await press(chatTab, 'ArrowRight')
      expect(document.activeElement).toBe(nextResultsTab)
      expect(screen.host.querySelector<HTMLElement>('.ln-results')?.hidden).toBe(false)
    } finally {
      await screen.unmount()
    }
  })

  it('keeps stable tab ids and resets to chat when the thread changes', async () => {
    const { client } = fakeClient()
    const screen = await render(view(client, groupThread(), resultBundles()))
    try {
      const [chatTab, resultsTab] = tabsOf(screen.host)
      const ids = [chatTab.id, resultsTab.id]
      await press(chatTab, 'End')
      expect(resultsTab.getAttribute('aria-selected')).toBe('true')

      const secondThread = snapshot('另一个线程', [member('a1', 'Nova')], {
        thread: {
          id: 'th-2', title: '另一个线程', defaultLeadAgentId: 'a1',
          projectPath: '/repo/app', projectBindingKind: 'directory', version: 1
        }
      })
      await screen.rerender(view(client, secondThread, [bundleWith('th-2', [artifact({})])], {
        item: item({ id: 'th-2', threadId: 'th-2', title: '另一个线程' })
      }))
      const nextTabs = tabsOf(screen.host)
      expect(nextTabs.map(tab => tab.id)).toEqual(ids)
      expect(nextTabs[0].getAttribute('aria-selected')).toBe('true')
      expect(nextTabs[1].getAttribute('aria-selected')).toBe('false')
      expect(nextTabs[0].tabIndex).toBe(0)
      expect(nextTabs[1].tabIndex).toBe(-1)
      expect(screen.host.querySelector<HTMLElement>('.ln-transcript')?.hidden).toBe(false)
      expect(screen.host.querySelector<HTMLElement>('.ln-results')?.hidden).toBe(true)
    } finally {
      await screen.unmount()
    }
  })
})

describe('chat live log', () => {
  it('does not announce history that finishes loading after the empty thread shell', async () => {
    const { client } = fakeClient()
    const thread = groupThread()
    const screen = await render(view(client, thread, [], { loading: true }))
    try {
      const history = snapshot('发版群', [member('a1', 'Nova')], { messages: [message(9)] })
      await screen.rerender(view(client, history))
      expect(logOf(screen.host).textContent).toBe('')
    } finally { await screen.unmount() }
  })

  it('never uses the current recipient to enable proposals from a missing author', async () => {
    const { client } = fakeClient()
    const body = ['```loom-capability-proposal', JSON.stringify({ kind: 'rule', name: 'brief', description: 'Short responses', body: 'Start with a summary.' }), '```'].join('\n')
    const thread = snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')], {
      messages: [message(1, { authorId: 'removed', body })]
    })
    const screen = await render(view(client, thread, [], { draft: '@Iris ' }))
    try {
      const proposal = screen.host.querySelector<HTMLElement>('[aria-label="能力提案"]')
      expect(proposal).not.toBeNull()
      expect(proposal?.textContent).not.toContain('启用对象')
      expect(proposal?.querySelector<HTMLButtonElement>('button.is-primary')?.disabled).toBe(true)
      expect(proposal?.querySelector<HTMLButtonElement>('button:not(.is-primary)')?.disabled).toBe(false)
    } finally { await screen.unmount() }
  })

  it('announces only new visible assistant replies using the monotonic sequence boundary', async () => {
    const { client } = fakeClient()
    const oldAgent = message(10, { id: 'm-old', sourceAgentRunId: 'run-old', body: '旧历史正文' })
    const screen = await render(view(client, snapshot('发版群', [member('a1', 'Nova')], {
      messages: [oldAgent],
      agentRuns: []
    })))
    try {
      const log = logOf(screen.host)
      expect(log.classList.contains('ln-sr-only')).toBe(true)
      expect(log.getAttribute('role')).toBe('log')
      expect(log.getAttribute('aria-live')).toBe('polite')
      expect(log.getAttribute('aria-relevant')).toBe('additions')
      expect(log.getAttribute('aria-atomic')).toBe('false')
      expect(log.textContent).toBe('')

      // 历史分页补回更旧消息、较旧 run 投影此时才出现：都不该播报。
      await screen.rerender(view(client, snapshot('发版群', [member('a1', 'Nova')], {
        messages: [
          oldAgent,
          message(1, { id: 'm-back-1', sourceAgentRunId: 'run-back-1', body: '更旧历史一' }),
          message(2, { id: 'm-back-2', authorType: 'user', authorId: 'local_user', body: '更旧历史二' }),
          message(3, { id: 'm-back-3', sourceAgentRunId: 'run-back-2', body: '更旧历史三' })
        ],
        agentRuns: [run({ id: 'run-old' }), run({ id: 'run-back-1' }), run({ id: 'run-back-2' })]
      })))
      expect(log.textContent).toBe('')

      // 活跃 run 尚未结束：等待。
      const newMessage = message(11, { id: 'm-new', sourceAgentRunId: 'run-new', body: '新回复正文不应进入播报' })
      await screen.rerender(view(client, snapshot('发版群', [member('a1', 'Nova')], {
        messages: [oldAgent, newMessage],
        agentRuns: [run({ id: 'run-old' }), run({ id: 'run-new', status: 'running', endedAt: null })]
      })))
      expect(log.textContent).toBe('')

      // 活跃转成功：恰好播报一次，不抄正文。
      await screen.rerender(view(client, snapshot('发版群', [member('a1', 'Nova')], {
        messages: [oldAgent, newMessage],
        agentRuns: [run({ id: 'run-old' }), run({ id: 'run-new' })]
      })))
      expect(log.children).toHaveLength(1)
      expect(log.textContent).toBe('Nova 有新回复')
      expect(log.textContent).not.toContain('新回复正文不应进入播报')
      expect(screen.host.textContent).toContain('新回复正文不应进入播报')

      // 同 ID/同 sequence 重复快照不重复播报。
      await screen.rerender(view(client, snapshot('发版群', [member('a1', 'Nova')], {
        messages: [oldAgent, message(11, { id: 'm-new', sourceAgentRunId: 'run-new', body: '新回复正文不应进入播报' })],
        agentRuns: [run({ id: 'run-old' }), run({ id: 'run-new' })]
      })))
      expect(log.children).toHaveLength(1)

      // 失败/取消不谎报“有新回复”，并推进边界。
      const failedMessage = message(12, { id: 'm-failed', sourceAgentRunId: 'run-failed', body: '失败回复' })
      const cancelledMessage = message(13, { id: 'm-cancelled', sourceAgentRunId: 'run-cancelled', body: '取消回复' })
      await screen.rerender(view(client, snapshot('发版群', [member('a1', 'Nova')], {
        messages: [oldAgent, newMessage, failedMessage, cancelledMessage],
        agentRuns: [
          run({ id: 'run-old' }), run({ id: 'run-new' }),
          run({ id: 'run-failed', status: 'failed' }), run({ id: 'run-cancelled', status: 'cancelled' })
        ]
      })))
      expect(log.children).toHaveLength(1)
      expect(log.textContent).toBe('Nova 有新回复')

      // 乐观自发消息、用户回显都不是助手播报。
      const outgoing: OutgoingSend[] = [{
        localId: 'out-1', originKey: 'th-1', itemId: 'th-1', threadId: 'th-1', agentId: 'a1',
        draft: { text: '我发的乐观消息', files: [] }, consume: true, status: 'sending',
        threadMessageId: null, baselineIds: [], createdAt: '2026-12-27T00:00:00.000Z'
      }]
      await screen.rerender(view(client, snapshot('发版群', [member('a1', 'Nova')], {
        messages: [
          oldAgent, newMessage, failedMessage, cancelledMessage,
          message(14, { id: 'm-user', authorType: 'user', authorId: 'local_user', body: '我发的服务端回显' })
        ],
        agentRuns: [
          run({ id: 'run-old' }), run({ id: 'run-new' }),
          run({ id: 'run-failed', status: 'failed' }), run({ id: 'run-cancelled', status: 'cancelled' })
        ]
      }), [], { outgoing }))
      expect(log.children).toHaveLength(1)
      expect(log.textContent).not.toContain('我发的乐观消息')
      expect(log.textContent).not.toContain('我发的服务端回显')

      // 无 sender 文案走短回退；无 run 的助手消息视为已完成。
      await screen.rerender(view(client, snapshot('发版群', [member('a1', 'Nova')], {
        messages: [
          oldAgent, newMessage, failedMessage, cancelledMessage,
          message(14, { id: 'm-user', authorType: 'user', authorId: 'local_user', body: '我发的服务端回显' }),
          message(15, { id: 'm-anon', authorId: 'unknown', authorDisplayName: null, body: '匿名回复' })
        ],
        agentRuns: [
          run({ id: 'run-old' }), run({ id: 'run-new' }),
          run({ id: 'run-failed', status: 'failed' }), run({ id: 'run-cancelled', status: 'cancelled' })
        ]
      }), [], { outgoing }))
      expect(log.children).toHaveLength(2)
      expect(log.lastElementChild?.textContent).toBe('新回复')
    } finally {
      await screen.unmount()
    }
  })

  it('announces completed replies independently when another agent is still working', async () => {
    const { client } = fakeClient()
    const screen = await render(view(client, groupThread()))
    const messages = [message(1, { id: 'a', sourceAgentRunId: 'missing' }),
      message(2, { id: 'b', sourceAgentRunId: 'slow' }), message(3, { id: 'c', authorId: 'a2' })]
    const next = (status: string) => snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')], {
      messages, agentRuns: [run({ id: 'slow', status })]
    })
    try {
      await screen.rerender(view(client, next('running')))
      expect(logOf(screen.host).textContent).toBe('Iris 有新回复')
      await screen.rerender(view(client, next('succeeded')))
      expect(Array.from(logOf(screen.host).children, el => el.textContent)).toEqual(['Iris 有新回复', 'Nova 有新回复'])
    } finally { await screen.unmount() }
  })

  it('isolates the sequence boundary per thread and does not replay history on switch', async () => {
    const { client } = fakeClient()
    const firstOld = message(1, { id: 'm-t1-old', sourceAgentRunId: 'run-t1-old', body: '线程一旧历史' })
    const firstNew = message(2, { id: 'm-t1-new', sourceAgentRunId: 'run-t1-new', body: '线程一新回复' })
    const screen = await render(view(client, snapshot('发版群', [member('a1', 'Nova')], {
      messages: [firstOld],
      agentRuns: [run({ id: 'run-t1-old' })]
    })))
    try {
      const log = logOf(screen.host)
      expect(log.textContent).toBe('')
      await screen.rerender(view(client, snapshot('发版群', [member('a1', 'Nova')], {
        messages: [firstOld, firstNew],
        agentRuns: [run({ id: 'run-t1-old' }), run({ id: 'run-t1-new' })]
      })))
      expect(log.children).toHaveLength(1)
      expect(log.textContent).toBe('Nova 有新回复')

      const secondThread = {
        thread: {
          id: 'th-2', title: '另一个线程', defaultLeadAgentId: 'a1',
          projectPath: '/repo/app', projectBindingKind: 'directory', version: 1
        }
      }
      const secondItem = item({ id: 'th-2', threadId: 'th-2', title: '另一个线程' })
      const secondOld = message(5, { id: 'm-t2-old', sourceAgentRunId: 'run-t2-old', body: '线程二旧历史' })
      const secondNew = message(6, { id: 'm-t2-new', sourceAgentRunId: 'run-t2-new', body: '线程二新回复' })
      await screen.rerender(view(client, snapshot('另一个线程', [member('a1', 'Nova')], {
        ...secondThread,
        messages: [secondOld],
        agentRuns: [run({ id: 'run-t2-old' })]
      }), [], { item: secondItem }))
      expect(log.textContent).toBe('')
      await screen.rerender(view(client, snapshot('另一个线程', [member('a1', 'Nova')], {
        ...secondThread,
        messages: [secondOld, secondNew],
        agentRuns: [run({ id: 'run-t2-old' }), run({ id: 'run-t2-new' })]
      }), [], { item: secondItem }))
      expect(log.children).toHaveLength(1)
      expect(log.textContent).toBe('Nova 有新回复')

      await screen.rerender(view(client, snapshot('发版群', [member('a1', 'Nova')], {
        messages: [firstOld, firstNew],
        agentRuns: [run({ id: 'run-t1-old' }), run({ id: 'run-t1-new' })]
      })))
      expect(log.textContent).toBe('')
    } finally {
      await screen.unmount()
    }
  })
})

describe('progress quick look', () => {
  const activeRun = (over: Record<string, unknown> = {}) =>
    run({ id: 'run-live', status: 'running', endedAt: null, ...over })
  const singleThread = (agentRuns: unknown[] = [activeRun()], over: Record<string, unknown> = {}) =>
    snapshot('与 Nova 的对话', [member('a1', 'Nova')], { agentRuns, ...over })
  const progressToggle = (host: HTMLElement): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>('[data-testid="run-progress-toggle"]')
  const toggleCount = (host: HTMLElement): number =>
    host.querySelectorAll('[data-testid="run-progress-toggle"]').length
  const offersHint = (host: HTMLElement): boolean => {
    const toggle = progressToggle(host)
    return (host.textContent ?? '').includes('查看当前进度')
      || [toggle?.getAttribute('aria-label'), toggle?.getAttribute('title')]
        .some(value => (value ?? '').includes('查看当前进度'))
  }

  it('offers 查看当前进度 for pure progress short questions with one active single-chat run', async () => {
    const { client } = fakeClient()
    for (const draft of ['目前进度呢？', '做到哪了', 'any updates?', '还有多久？', '请问目前进展怎么样了？', '目前 进度 呢？', '请问目前进展如何了？']) {
      const screen = await render(view(client, singleThread(), [], { draft }))
      try {
        expect(progressToggle(screen.host), draft).not.toBeNull()
        expect(offersHint(screen.host), draft).toBe(true)
        expect(toggleCount(screen.host), draft).toBe(1)
      } finally {
        await screen.unmount()
      }
    }
  })

  it('keeps the hint when an unrelated earlier run failed but the current run is healthy', async () => {
    const { client } = fakeClient()
    const thread = singleThread([
      run({ id: 'run-old', status: 'failed', endedAt: '2026-11-27T10:00:40.000Z' }),
      activeRun()
    ])
    const screen = await render(view(client, thread, [], { draft: '目前进度呢？' }))
    try {
      expect(progressToggle(screen.host)).not.toBeNull()
      expect(offersHint(screen.host)).toBe(true)
    } finally {
      await screen.unmount()
    }
  })

  it('expands and collapses real progress on the single action without sending, faking a reply, or dropping the draft', async () => {
    const { client, request } = fakeClient()
    const onDraft = vi.fn(), onSend = vi.fn()
    const screen = await render(view(client, singleThread(), [], { draft: '目前进度呢？', onDraft, onSend }))
    try {
      const textarea = screen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
      expect(textarea.value).toBe('目前进度呢？')
      const toggle = progressToggle(screen.host)
      expect(toggle).not.toBeNull()
      expect(toggle?.tagName).toBe('BUTTON')
      expect(toggle?.disabled).toBe(false)
      expect(toggle?.getAttribute('aria-expanded')).toBe('false')
      expect(offersHint(screen.host)).toBe(true)
      expect(toggleCount(screen.host)).toBe(1)
      const callsBeforeClick = request.mock.calls.length
      await click(toggle as HTMLButtonElement)
      const expandedToggle = progressToggle(screen.host)
      expect(expandedToggle?.getAttribute('aria-expanded')).toBe('true')
      expect(toggleCount(screen.host)).toBe(1)
      expect(screen.host.textContent).toContain('Nova')
      const detailId = expandedToggle?.getAttribute('aria-controls')
      if (detailId) {
        const detail = document.getElementById(detailId)
        expect(detail).not.toBeNull()
        expect(detail?.hidden).toBe(false)
        expect(detail?.textContent?.trim()).not.toBe('')
      }
      expect(onSend).not.toHaveBeenCalled()
      expect(onDraft).not.toHaveBeenCalled()
      expect(textarea.value).toBe('目前进度呢？')
      expect(screen.host.querySelectorAll('.ln-message.is-assistant')).toHaveLength(0)
      const laterMethods = request.mock.calls.slice(callsBeforeClick).map(call => String(call[0]))
      expect(laterMethods.filter(method => method !== 'preferences.tasks.get' && !method.startsWith('agentRunExecution.'))).toEqual([])
      await click(expandedToggle as HTMLButtonElement)
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('false')
      expect(offersHint(screen.host)).toBe(true)
      expect(toggleCount(screen.host)).toBe(1)
    } finally {
      await screen.unmount()
    }
  })

  it('leaves Enter and the send button working while the progress hint is offered', async () => {
    const { client } = fakeClient()
    const onSend = vi.fn(), onDraft = vi.fn()
    const screen = await render(view(client, singleThread(), [], { draft: '目前进度呢？', onSend, onDraft }))
    try {
      expect(offersHint(screen.host)).toBe(true)
      const textarea = screen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
      const event = await press(textarea, 'Enter')
      expect(event.defaultPrevented).toBe(true)
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onDraft).not.toHaveBeenCalled()
      expect(textarea.value).toBe('目前进度呢？')
      onSend.mockClear()
      const send = screen.host.querySelector<HTMLButtonElement>('.ln-send-button') as HTMLButtonElement
      expect(send.disabled).toBe(false)
      await click(send)
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onDraft).not.toHaveBeenCalled()
      expect(textarea.value).toBe('目前进度呢？')
    } finally {
      await screen.unmount()
    }
  })

  it('withholds the hint for group, multiple runs, attachments, quote, @, retry, submitting, stopping, mismatch, unconfirmed and non-question drafts', async () => {
    const { client } = fakeClient()
    const file = new File(['x'], 'note.txt')
    const quote = { artifactId: 'a1', version: 1, kind: 'text' as const, text: '原文' }
    const cases: Array<{ name: string; thread: ThreadSnapshot; over?: Partial<ViewProps>; toggle: boolean }> = [
      { name: 'group chat', thread: snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')], { agentRuns: [activeRun()] }), over: { draft: '目前进度呢？' }, toggle: true },
      { name: 'multiple active runs', thread: singleThread([activeRun(), activeRun({ id: 'run-2' })]), over: { draft: '目前进度呢？' }, toggle: true },
      { name: 'no active run', thread: singleThread([]), over: { draft: '目前进度呢？' }, toggle: false },
      { name: 'attachments', thread: singleThread(), over: { draft: '目前进度呢？', files: [file] }, toggle: true },
      { name: 'quote', thread: singleThread(), over: { draft: '目前进度呢？', quote, onRemoveQuote: () => {} }, toggle: true },
      { name: '@ mention', thread: singleThread(), over: { draft: '@Nova 目前进度呢？' }, toggle: true },
      { name: 'error/retry context', thread: singleThread(), over: { draft: '目前进度呢？', error: '连接中断' }, toggle: true },
      { name: 'recoverable retry context', thread: singleThread(), over: { draft: '目前进度呢？', error: '连接中断', errorRecovery: { text: '失败原文', files: [] }, onRetryFailed: () => {} }, toggle: true },
      { name: 'submitting', thread: singleThread(), over: { draft: '目前进度呢？', sending: true }, toggle: true },
      { name: 'stopping', thread: singleThread(), over: { draft: '目前进度呢？', stoppingRunIds: ['run-live'] }, toggle: true },
      { name: 'cancel requested', thread: singleThread([activeRun({ cancelRequestedAt: '2026-11-27T10:00:05.000Z' })]), over: { draft: '目前进度呢？' }, toggle: true },
      { name: 'unconfirmed send', thread: singleThread(), over: { draft: '目前进度呢？', pendingConfirmationIds: ['out-1'] }, toggle: true },
      { name: 'thread mismatch', thread: singleThread(), over: { draft: '目前进度呢？', item: item({ id: 'th-2', threadId: 'th-2', title: '另一个线程' }) }, toggle: false },
      { name: 'non-current assistant run', thread: singleThread([activeRun({ agentId: 'a2' })]), over: { draft: '目前进度呢？' }, toggle: true },
      { name: 'non-question', thread: singleThread(), over: { draft: '目前进度呢？顺便看下日志' }, toggle: true },
      { name: 'ambiguous question', thread: singleThread(), over: { draft: '如何？' }, toggle: true },
      { name: 'approval pending', thread: singleThread([activeRun({ status: 'waiting', waitReason: 'approval' })]), over: { draft: '目前进度呢？' }, toggle: true },
      { name: 'queued', thread: singleThread([activeRun({ status: 'queued' })]), over: { draft: '目前进度呢？' }, toggle: true },
      { name: 'translation', thread: singleThread(), over: { draft: '翻译 any updates?' }, toggle: true },
      { name: 'multi-intent', thread: singleThread(), over: { draft: '还有多久？顺便改主题' }, toggle: true },
      { name: 'pause', thread: singleThread(), over: { draft: '暂停' }, toggle: true }
    ]
    for (const entry of cases) {
      const screen = await render(view(client, entry.thread, [], entry.over))
      try {
        expect(progressToggle(screen.host) !== null, entry.name).toBe(entry.toggle)
        expect(offersHint(screen.host), entry.name).toBe(false)
        if (entry.toggle) expect(toggleCount(screen.host), entry.name).toBe(1)
      } finally {
        await screen.unmount()
      }
    }
  })

  it('clears expanded progress on thread switch, running-empty and same-thread new batch', async () => {
    const { client } = fakeClient()
    const secondItem = item({ id: 'th-2', threadId: 'th-2', title: '另一个线程' })
    const secondThread = (agentRuns: unknown[]) => snapshot('另一个线程', [member('a1', 'Nova')], {
      thread: { id: 'th-2', title: '另一个线程', defaultLeadAgentId: 'a1', projectPath: '/repo/app', projectBindingKind: 'directory', version: 1 },
      agentRuns
    })
    const screen = await render(view(client, singleThread(), [], { draft: '目前进度呢？' }))
    try {
      await click(progressToggle(screen.host) as HTMLButtonElement)
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('true')
      await screen.rerender(view(client, secondThread([activeRun({ id: 'run-2', threadId: 'th-2' })]), [], {
        item: secondItem, draft: '目前进度呢？'
      }))
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('false')
      expect(offersHint(screen.host)).toBe(true)
      await click(progressToggle(screen.host) as HTMLButtonElement)
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('true')
      await screen.rerender(view(client, secondThread([]), [], { item: secondItem, draft: '目前进度呢？' }))
      expect(progressToggle(screen.host)).toBeNull()
      await screen.rerender(view(client, secondThread([activeRun({ id: 'run-next', threadId: 'th-2' })]), [], {
        item: secondItem, draft: '目前进度呢？'
      }))
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('false')
      expect(offersHint(screen.host)).toBe(true)
      await click(progressToggle(screen.host) as HTMLButtonElement)
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('true')
      await screen.rerender(view(client, secondThread([activeRun({ id: 'run-replaced', threadId: 'th-2' })]), [], {
        item: secondItem, draft: '目前进度呢？'
      }))
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('false')
      expect(offersHint(screen.host)).toBe(true)
    } finally {
      await screen.unmount()
    }
  })

  it('keeps expanded progress stable while the active roster grows or shrinks', async () => {
    const { client } = fakeClient()
    const screen = await render(view(client, singleThread(), [], { draft: '目前进度呢？' }))
    try {
      const trigger = progressToggle(screen.host)!
      trigger.focus()
      await click(trigger)
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('true')
      await screen.rerender(view(client, singleThread([activeRun(), activeRun({ id: 'run-2' })]), [], { draft: '目前进度呢？' }))
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('true')
      expect(progressToggle(screen.host)).toBe(trigger)
      expect(document.activeElement).toBe(trigger)
      expect(offersHint(screen.host)).toBe(false)
      await screen.rerender(view(client, singleThread([activeRun()]), [], { draft: '目前进度呢？' }))
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('true')
      await click(progressToggle(screen.host) as HTMLButtonElement)
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('false')
      expect(offersHint(screen.host)).toBe(true)
    } finally {
      await screen.unmount()
    }
  })

  it('wires single-run stop and stopping disable through the progress block', async () => {
    const { client } = fakeClient()
    const onStopRun = vi.fn()
    const thread = singleThread()
    const stopButton = (host: HTMLElement) => Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find(button => button.getAttribute('aria-label') === '停止本次运行') ?? null
    const screen = await render(view(client, thread, [], { onStopRun }))
    try {
      const stop = stopButton(screen.host)
      expect(stop).not.toBeNull()
      expect(stop?.disabled).toBe(false)
      await click(stop as HTMLButtonElement)
      expect(onStopRun).toHaveBeenCalledWith(expect.objectContaining({ id: 'run-live' }))
      await screen.rerender(view(client, thread, [], { onStopRun, stoppingRunIds: ['run-live'] }))
      const stopping = stopButton(screen.host)
      expect(stopping?.disabled).toBe(true)
    } finally {
      await screen.unmount()
    }
  })
})
