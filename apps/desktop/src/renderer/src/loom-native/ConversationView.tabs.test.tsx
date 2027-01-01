// @vitest-environment happy-dom
import { act, useState, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import type { LoomArtifact, LoomCandidate, MissionRecord } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { ThreadClientProvider } from '../camp-client'
import { ExecutionToolGroupStateContext } from '../ExecutionToolGroup'
import type { AgentProfile, ConversationItem, ThreadSnapshot, WorkBundle } from './types'
import type { OutgoingSend } from './outgoing-sends'
import { ConversationView } from './ConversationView'
import * as foreground from './ForegroundAsk'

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
  it('keeps the member, project and results actions inside the identity menu', async () => {
    const { client } = fakeClient()
    const onManageMembers = vi.fn(), onWorkspaceManager = vi.fn()
    const screen = await render(view(client, groupThread(), resultBundles(), { onManageMembers, onWorkspaceManager }))
    try {
      const header = screen.host.querySelector<HTMLElement>('.ln-chat-header')!
      expect(header.querySelector('.ln-chat-root,.ln-chat-members-trigger')).toBeNull()
      const identity = header.querySelector<HTMLButtonElement>('.ln-identity-pill')!
      const choose = async (part: string) => {
        await click(identity)
        const action = Array.from(document.querySelectorAll<HTMLElement>('.ln-context-action-menu [role="menuitem"]'))
          .find(element => element.textContent?.includes(part))
        expect(action).toBeDefined()
        await click(action!)
      }
      await choose('管理群聊成员')
      expect(onManageMembers).toHaveBeenCalledOnce()
      await choose('当前工作目录')
      expect(onWorkspaceManager).toHaveBeenCalledOnce()
      await choose('成果')
      expect(tabsOf(screen.host)[1].getAttribute('aria-selected')).toBe('true')
      await choose('返回对话')
      expect(screen.host.querySelector('.ln-transcript > .ln-transcript-inner')).not.toBeNull()
    } finally { await screen.unmount() }
  })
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

describe('foreground quick ask in the expanded progress capsule', () => {
  const activeRun = (over: Record<string, unknown> = {}) =>
    run({ id: 'run-live', status: 'running', endedAt: null, ...over })
  const singleThread = (agentRuns: unknown[] = [activeRun()], over: Record<string, unknown> = {}) =>
    snapshot('与 Nova 的对话', [member('a1', 'Nova')], { agentRuns, ...over })
  const progressToggle = (host: HTMLElement): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>('[data-testid="run-progress-toggle"]')
  const enterAsk = async (host: HTMLElement) => {
    const button = host.querySelector<HTMLButtonElement>('[data-testid="foreground-open"]')!
    expect(button).not.toBeNull()
    await click(button)
    expect(host.querySelector('.ln-composer textarea')).toBeNull()
    expect(host.querySelectorAll('[data-testid="foreground-ask-input"]')).toHaveLength(1)
  }
  const leaveAsk = async (host: HTMLElement) => {
    await click(host.querySelector<HTMLButtonElement>('[data-testid="foreground-close"]')!)
    expect(host.querySelector('[data-testid="foreground-ask"]')).toBeNull()
    expect(host.querySelectorAll('.ln-composer textarea')).toHaveLength(1)
  }
  const askSection = (host: HTMLElement): HTMLElement | null =>
    host.querySelector<HTMLElement>('[data-testid="foreground-ask"]')
  const askInput = (host: HTMLElement): HTMLInputElement =>
    host.querySelector<HTMLInputElement>('[data-testid="foreground-ask-input"]') as HTMLInputElement
  const askSubmit = (host: HTMLElement): HTMLButtonElement =>
    host.querySelector<HTMLButtonElement>('[data-testid="foreground-ask-submit"]') as HTMLButtonElement
  const askAnswer = (host: HTMLElement): HTMLElement | null =>
    host.querySelector<HTMLElement>('[data-testid="foreground-ask-answer"]')
  const bringButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-testid="foreground-ask-bring"]')

  function foregroundClient() {
    const pending: Array<{ method: string; args: unknown; resolve(value: unknown): void; reject(reason?: unknown): void }> = []
    const request = vi.fn((method: string, args?: unknown) => {
      if (method === 'preferences.tasks.get') return Promise.resolve({ enabled: false, headsUpAfterSequence: 0, observedThroughChangeSequence: 0 })
      if (method === 'agentRunExecution.page') {
        const a = args as { threadId: string; agentRunId: string; beforeSequence?: number; afterSequence?: number }
        return Promise.resolve({ schemaVersion: 3, threadId: a.threadId, agentRunId: a.agentRunId,
          throughSequence: 0, throughChangeSequence: 0, hasMore: false, blocks: [], activeBlocks: [],
          requestedBeforeSequence: a.beforeSequence ?? null, requestedAfterSequence: a.afterSequence ?? null,
          nextBeforeSequence: null, nextAfterSequence: null })
      }
      if (method === 'agentRunExecution.changes') {
        const a = args as { threadId: string; agentRunId: string; afterChangeSequence?: number }
        return Promise.resolve({ schemaVersion: 3, threadId: a.threadId, agentRunId: a.agentRunId,
          throughSequence: 0, throughChangeSequence: 0, hasMore: false, blocks: [], refreshedBlocks: [],
          requestedAfterChangeSequence: a.afterChangeSequence, nextAfterChangeSequence: null })
      }
      if (method === 'chat.muse.fastloop') return new Promise((resolve, reject) => { pending.push({ method, args, resolve, reject }) })
      return Promise.reject(new Error('Unexpected test request: ' + method))
    })
    return { client: { request } as unknown as ThreadClient, request, pending }
  }

  async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  async function settlePending(call: { resolve(value: unknown): void }, value: unknown): Promise<void> {
    await act(async () => { call.resolve(value); await Promise.resolve(); await Promise.resolve() })
  }

  it('opens only on request, restores the ordinary editor on Escape and preserves both drafts', async () => {
    const { client, pending } = foregroundClient()
    const onSend = vi.fn()
    const screen = await render(view(client, singleThread(), [], { draft: '保留普通草稿', onSend }))
    try {
      await enterAsk(screen.host)
      await typeInto(askInput(screen.host), '先问一句')
      await press(askInput(screen.host), 'Escape')
      expect(askSection(screen.host)).toBeNull()
      const editor = screen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea')!
      expect(editor.value).toBe('保留普通草稿')
      expect(document.activeElement).toBe(editor)
      await enterAsk(screen.host)
      expect(askInput(screen.host).value).toBe('先问一句')
      expect(pending).toHaveLength(0)
      expect(onSend).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })

  it('answers from the shared composer while the background run stays busy and never triggers a normal send', async () => {
    const { client, request, pending } = foregroundClient()
    const onSend = vi.fn(), onDraft = vi.fn(), onStopRun = vi.fn()
    const screen = await render(view(client, singleThread(), [], { draft: '目前进度呢？', onSend, onDraft, onStopRun }))
    try {
      expect(askSection(screen.host)).toBeNull()
      expect(screen.host.textContent).not.toContain('前台快问')
      await click(progressToggle(screen.host) as HTMLButtonElement)
      await enterAsk(screen.host)
      const ask = askSection(screen.host)
      expect(ask).not.toBeNull()
      expect(ask?.textContent).toContain('前台快问')
      expect(ask?.textContent).toContain('使用前台配置，不存历史。')
      const toggle = progressToggle(screen.host) as HTMLElement
      expect(toggle.compareDocumentPosition(ask as HTMLElement) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

      await typeInto(askInput(screen.host), '后台还在忙吗？')
      const enter = await press(askInput(screen.host), 'Enter')
      expect(enter.defaultPrevented).toBe(true)
      expect(pending).toHaveLength(1)
      expect(pending[0]?.method).toBe('chat.muse.fastloop')
      expect(pending[0]?.args).toEqual({ threadId: 'th-1', question: '后台还在忙吗？', effort: 'off', isolate: true })
      expect('text' in (pending[0]?.args as Record<string, unknown>)).toBe(false)
      const methods = request.mock.calls.map(call => call[0])
      expect(methods).not.toContain('thread.messages.send')
      expect(methods).not.toContain('chat.muse.inbox')
      expect(methods).not.toContain('chat.muse.fastloop.stop')
      expect(onSend).not.toHaveBeenCalled()
      expect(onDraft).not.toHaveBeenCalled()
      expect(onStopRun).not.toHaveBeenCalled()

      await settlePending(pending[0]!, { isolated: true, threadId: 'th-1', text: '前台快答正文', reasoning: '不可见推理' })
      expect(askAnswer(screen.host)?.textContent).toBe('前台快答正文')
      expect(screen.host.textContent).not.toContain('不可见推理')
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('true')
      expect(screen.host.textContent).toContain('Nova正在处理')
      await leaveAsk(screen.host)
      const composer = screen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
      expect(composer.value).toBe('目前进度呢？')
      expect(onSend).not.toHaveBeenCalled()
      expect(onDraft).not.toHaveBeenCalled()
    } finally {
      await screen.unmount()
    }
  })

  it.each(['  普通草稿\n保留空白  ', 'user@example.com', '＠Nova 请看'])('appends only the public reply once to single-chat draft %j and leaves Enter as the send action', async original => {
    const { client, pending } = foregroundClient()
    const thread = singleThread([activeRun({ canSteer: true, executionEpoch: 7 })])
    const onDraft = vi.fn(), onSend = vi.fn(), onStartNewTask = vi.fn(), onStopRun = vi.fn()
    const answer = '  公开答复\n第二行  '
    function Editor() {
      const [draft, setDraft] = useState(original)
      return view(client, thread, [], { draft, onDraft: value => { onDraft(value); setDraft(value) }, onSend, onStartNewTask, onStopRun })
    }
    const screen = await render(<Editor/>)
    try {
      await enterAsk(screen.host)
      await typeInto(askInput(screen.host), '只问前台')
      await press(askInput(screen.host), 'Enter')
      expect(bringButton(screen.host)).toBeNull()
      await settlePending(pending[0]!, { isolated: true, threadId: 'th-1', text: answer, reasoning: '不可带回的推理' })
      expect(onDraft).not.toHaveBeenCalled()
      const bring = bringButton(screen.host)!
      expect(bring.disabled).toBe(false)
      await act(async () => { askInput(screen.host).dispatchEvent(new Event('compositionstart', { bubbles: true })) })
      await click(bring)
      expect(onDraft).not.toHaveBeenCalled()
      await act(async () => { askInput(screen.host).dispatchEvent(new Event('compositionend', { bubbles: true })) })
      await act(async () => { bring.click(); bring.click() })
      expect(onDraft).toHaveBeenCalledTimes(1)
      expect(onDraft).toHaveBeenCalledWith(`${original}\n${answer}`)
      expect(askSection(screen.host)).toBeNull()
      const editors = screen.host.querySelectorAll<HTMLTextAreaElement>('.ln-composer textarea')
      expect(editors).toHaveLength(1)
      expect(editors[0]!.value).toBe(`${original}\n${answer}`)
      expect(document.activeElement).toBe(editors[0])
      await enterAsk(screen.host)
      expect(askInput(screen.host).value).toBe('只问前台')
      expect(bringButton(screen.host)?.disabled).toBe(true)
      await leaveAsk(screen.host)
      expect(pending).toHaveLength(1)
      expect(onSend).not.toHaveBeenCalled()
      expect(onStopRun).not.toHaveBeenCalled()
      expect(onStartNewTask).not.toHaveBeenCalled()
      await press(screen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea')!, 'Enter')
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ steerTargets: [{ agentRunId: 'run-live', executionEpoch: 7 }] }))
    } finally { await screen.unmount() }
  })

  it('rejects a retained host callback after client and epoch A→B→A, even for identical public text and scope', async () => {
    const first = foregroundClient(), second = foregroundClient()
    const onDraft = vi.fn(), onSend = vi.fn()
    const show = (client: ThreadClient, epoch: number) => view(client, singleThread([activeRun({ executionEpoch: epoch })]), [], { onDraft, onSend })
    // Observe the real component without replacing its input, request or click handling.
    const surface = vi.spyOn(foreground, 'ForegroundAsk')
    const screen = await render(show(first.client, 7))
    const answer = '相同公开答复'
    const askAgain = async () => {
      await typeInto(askInput(screen.host), '当前问题')
      await click(askSubmit(screen.host))
      await settlePending(first.pending.at(-1)!, { isolated: true, threadId: 'th-1', text: answer })
      return surface.mock.calls.at(-1)![0]
    }
    try {
      await enterAsk(screen.host)
      const old = await askAgain()
      expect(old.canBringAnswerToDraft).toBe(true)
      await screen.rerender(show(first.client, 8))
      expect(bringButton(screen.host)).toBeNull()
      await screen.rerender(show(second.client, 7))
      await screen.rerender(show(first.client, 7))
      expect(askAnswer(screen.host)).toBeNull()
      const fresh = await askAgain()
      expect(fresh.controller.scope).toBe(old.controller.scope)
      await act(async () => {
        old.onBringAnswerToDraft!(answer, old.controller.scope)
        fresh.onBringAnswerToDraft!('并非当前答复', fresh.controller.scope)
        fresh.onBringAnswerToDraft!(answer, `${fresh.controller.scope}:other`)
      })
      expect(onDraft).not.toHaveBeenCalled()
      await click(bringButton(screen.host)!)
      expect(onDraft).toHaveBeenCalledTimes(1)
      expect(onDraft).toHaveBeenCalledWith(answer)
      expect(onSend).not.toHaveBeenCalled()
    } finally { await screen.unmount(); surface.mockRestore() }
  })

  it('checks the current plain draft, busy state and combined UTF-8 limit without truncating either side', async () => {
    const { client, pending } = foregroundClient()
    const onDraft = vi.fn(), onSend = vi.fn()
    const thread = singleThread()
    const show = (over: Partial<ViewProps> = {}) => view(client, thread, [], { draft: '初稿', onDraft, onSend, ...over })
    const screen = await render(show())
    try {
      await enterAsk(screen.host)
      await typeInto(askInput(screen.host), '问题')
      await click(askSubmit(screen.host))
      await settlePending(pending[0]!, { isolated: true, threadId: 'th-1', text: '答' })
      for (const blocked of [{ sending: true }, { pendingConfirmationIds: ['pending'] }]) {
        await screen.rerender(show(blocked))
        expect(bringButton(screen.host)?.disabled).toBe(true)
        await click(bringButton(screen.host)!)
      }
      const full = 'a'.repeat(1_048_576 - 4) // LF + 答 occupy four bytes.
      await screen.rerender(show({ draft: `${full}a` }))
      expect(bringButton(screen.host)?.disabled).toBe(true)
      expect(screen.host.textContent).toContain('追加后将超过草稿上限，原草稿未更改。')
      await click(bringButton(screen.host)!)
      expect(onDraft).not.toHaveBeenCalled()
      expect(askAnswer(screen.host)?.textContent).toBe('答')
      await screen.rerender(show({ draft: full }))
      expect(bringButton(screen.host)?.disabled).toBe(false)
      await click(bringButton(screen.host)!)
      expect(onDraft).toHaveBeenCalledTimes(1)
      expect(onDraft).toHaveBeenCalledWith(`${full}\n答`)
      expect(onSend).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })

  it('does not lend a foreign or invalid root a draft action, even if isolated quick ask is available', async () => {
    for (const root of [activeRun({ executionEpoch: 0 }), activeRun({ threadId: 'th-2' })]) {
      const { client, pending } = foregroundClient()
      const onDraft = vi.fn()
      const screen = await render(view(client, singleThread([root]), [], { onDraft }))
      try {
        await enterAsk(screen.host)
        await typeInto(askInput(screen.host), '问题')
        await click(askSubmit(screen.host))
        await settlePending(pending[0]!, { isolated: true, threadId: 'th-1', text: '公开答复' })
        expect(bringButton(screen.host)?.disabled).toBe(true)
        await click(bringButton(screen.host)!)
        expect(onDraft).not.toHaveBeenCalled()
      } finally { await screen.unmount() }
    }
  })

  it('keeps an in-flight ask across collapse and shows only the newest valid answer', async () => {
    const { client, pending } = foregroundClient()
    const screen = await render(view(client, singleThread(), [], { draft: '目前进度呢？' }))
    try {
      await click(progressToggle(screen.host) as HTMLButtonElement)
      await enterAsk(screen.host)
      await typeInto(askInput(screen.host), '折叠后还在吗？')
      await click(askSubmit(screen.host))
      expect(pending).toHaveLength(1)
      await click(progressToggle(screen.host) as HTMLButtonElement)
      expect(progressToggle(screen.host)?.getAttribute('aria-expanded')).toBe('false')
      expect(askSection(screen.host)).toBeNull()
      await settlePending(pending[0]!, { isolated: true, threadId: 'th-1', text: '折叠期间到达的回答' })
      await click(progressToggle(screen.host) as HTMLButtonElement)
      await enterAsk(screen.host)
      expect(askAnswer(screen.host)?.textContent).toBe('折叠期间到达的回答')

      await typeInto(askInput(screen.host), '第一问')
      await click(askSubmit(screen.host))
      await typeInto(askInput(screen.host), '第二问')
      await click(askSubmit(screen.host))
      expect(pending).toHaveLength(3)
      await settlePending(pending[1]!, { isolated: true, threadId: 'th-1', text: '旧回答' })
      expect(askAnswer(screen.host)).toBeNull()
      expect(screen.host.textContent).not.toContain('旧回答')
      await settlePending(pending[2]!, { isolated: true, threadId: 'th-1', text: '新回答' })
      expect(askAnswer(screen.host)?.textContent).toBe('新回答')
      expect(screen.host.textContent).not.toContain('旧回答')
    } finally {
      await screen.unmount()
    }
  })

  it('rejects non-isolated or wrong-thread responses and clears on thread or connection change', async () => {
    const first = foregroundClient()
    const second = foregroundClient()
    const screen = await render(view(first.client, singleThread(), [], { draft: '目前进度呢？' }))
    try {
      await click(progressToggle(screen.host) as HTMLButtonElement)
      await enterAsk(screen.host)
      await typeInto(askInput(screen.host), '未隔离问题')
      await click(askSubmit(screen.host))
      await settlePending(first.pending[0]!, { isolated: false, threadId: 'th-1', text: '未隔离回答', reasoning: '未隔离推理' })
      expect(askAnswer(screen.host)).toBeNull()
      expect(screen.host.textContent).not.toContain('未隔离回答')
      expect(screen.host.textContent).not.toContain('未隔离推理')
      expect(screen.host.textContent).toContain('前台快问暂时没有回答，请稍后再试。')

      await typeInto(askInput(screen.host), '错线程问题')
      await click(askSubmit(screen.host))
      await settlePending(first.pending[1]!, { isolated: true, threadId: 'th-2', text: '错线程回答' })
      expect(askAnswer(screen.host)).toBeNull()
      expect(screen.host.textContent).not.toContain('错线程回答')

      await typeInto(askInput(screen.host), '旧线程问题')
      await click(askSubmit(screen.host))
      expect(first.pending).toHaveLength(3)
      const secondItem = item({ id: 'th-2', threadId: 'th-2', title: '另一个线程' })
      const secondThread = snapshot('另一个线程', [member('a1', 'Nova')], {
        thread: { id: 'th-2', title: '另一个线程', defaultLeadAgentId: 'a1', projectPath: '/repo/app', projectBindingKind: 'directory', version: 1 },
        agentRuns: [activeRun({ id: 'run-2', threadId: 'th-2' })]
      })
      await screen.rerender(view(first.client, secondThread, [], { item: secondItem, draft: '目前进度呢？' }))
      expect(askSection(screen.host)).toBeNull()
      await click(progressToggle(screen.host) as HTMLButtonElement)
      await enterAsk(screen.host)
      expect(askInput(screen.host).value).toBe('')
      await settlePending(first.pending[2]!, { isolated: true, threadId: 'th-1', text: '旧线程回答' })
      expect(screen.host.textContent).not.toContain('旧线程回答')

      await typeInto(askInput(screen.host), '旧连接问题')
      await click(askSubmit(screen.host))
      expect(first.pending).toHaveLength(4)
      await screen.rerender(view(second.client, secondThread, [], { item: secondItem, draft: '目前进度呢？' }))
      expect(askInput(screen.host).value).toBe('')
      await typeInto(askInput(screen.host), '新连接问题')
      await click(askSubmit(screen.host))
      expect(second.pending).toHaveLength(1)
      await settlePending(first.pending[3]!, { isolated: true, threadId: 'th-2', text: '旧连接回答' })
      expect(screen.host.textContent).not.toContain('旧连接回答')
      await settlePending(second.pending[0]!, { isolated: true, threadId: 'th-2', text: '新连接回答' })
      expect(askAnswer(screen.host)?.textContent).toBe('新连接回答')
    } finally {
      await screen.unmount()
    }
  })

  it('hides the foreground answer immediately when the active run id or epoch changes', async () => {
    const { client, pending } = foregroundClient()
    const screen = await render(view(client, singleThread([activeRun({ id: 'run-live', executionEpoch: 7 })]), [], { draft: '目前进度呢？' }))
    try {
      await click(progressToggle(screen.host) as HTMLButtonElement)
      await enterAsk(screen.host)
      await typeInto(askInput(screen.host), '后台还在忙吗？')
      await click(askSubmit(screen.host))
      await settlePending(pending[0]!, { isolated: true, threadId: 'th-1', text: '旧纪元回答' })
      expect(askAnswer(screen.host)?.textContent).toBe('旧纪元回答')
      await screen.rerender(view(client, singleThread([activeRun({ id: 'run-live', executionEpoch: 8 })]), [], { draft: '目前进度呢？' }))
      expect(askAnswer(screen.host)).toBeNull()
      expect(screen.host.textContent).not.toContain('旧纪元回答')
      expect(askInput(screen.host).value).toBe('')
    } finally {
      await screen.unmount()
    }
  })

  it('imports the plain draft once without changing it or duplicating the bring action', async () => {
    const { client, request } = foregroundClient()
    const onDraft = vi.fn()
    const screen = await render(view(client, singleThread(), [], { draft: '换个方法', onDraft }))
    try {
      await click(progressToggle(screen.host) as HTMLButtonElement)
      await enterAsk(screen.host)
      const imports = screen.host.querySelectorAll<HTMLButtonElement>('[data-testid="foreground-ask-import"]')
      expect(imports).toHaveLength(1)
      expect(screen.host.querySelector('[data-testid="foreground-ask-bring"]')).toBeNull()
      await click(imports[0] as HTMLButtonElement)
      expect(askInput(screen.host).value).toBe('换个方法')
      await leaveAsk(screen.host)
      const composer = screen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
      expect(composer.value).toBe('换个方法')
      expect(onDraft).not.toHaveBeenCalled()
      expect(request.mock.calls.map(call => call[0])).not.toContain('chat.muse.fastloop')
    } finally {
      await screen.unmount()
    }
  })

  it('shows the explicit midturn action from real steerTargets and retires the old epoch control', async () => {
    const { client } = foregroundClient()
    const onSend = vi.fn(), onDraft = vi.fn(), onStopRun = vi.fn()
    const draft = '补充一点：只看桌面'
    const screen = await render(view(client, singleThread([activeRun({ canSteer: true, executionEpoch: 7 })]), [], {
      draft, onSend, onDraft, onStopRun
    }))
    try {
      const action = screen.host.querySelector<HTMLButtonElement>('[data-testid="midturn-action"]')
      expect(action).not.toBeNull()
      expect(action?.textContent).toContain('发送补充到当前执行')
      await click(action as HTMLButtonElement)
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ steerTargets: [{ agentRunId: 'run-live', executionEpoch: 7 }] }))
      expect(onStopRun).not.toHaveBeenCalled()
      expect(onDraft).not.toHaveBeenCalled()

      await screen.rerender(view(client, singleThread([activeRun({ canSteer: true, executionEpoch: 8 })]), [], {
        draft, onSend, onDraft, onStopRun
      }))
      expect(action?.isConnected).toBe(false)
      await click(action as HTMLButtonElement)
      expect(onSend).toHaveBeenCalledTimes(1)
      const next = screen.host.querySelector<HTMLButtonElement>('[data-testid="midturn-action"]')
      expect(next).not.toBeNull()
      expect(next).not.toBe(action)
      await click(next as HTMLButtonElement)
      expect(onSend).toHaveBeenCalledTimes(2)
      expect(onSend).toHaveBeenLastCalledWith(expect.objectContaining({ steerTargets: [{ agentRunId: 'run-live', executionEpoch: 8 }] }))

      await screen.rerender(view(client, singleThread([activeRun({ canSteer: true, executionEpoch: 8 })]), [], {
        draft: '换个方法：先跑测试', onSend, onDraft, onStopRun
      }))
      const redirect = screen.host.querySelector<HTMLButtonElement>('[data-testid="midturn-action"]')
      expect(redirect?.textContent).toContain('发送改向说明（不停止运行）')
      await click(redirect as HTMLButtonElement)
      expect(onSend).toHaveBeenCalledTimes(3)
      expect(onStopRun).not.toHaveBeenCalled()
    } finally {
      await screen.unmount()
    }
  })

  it('withholds midturn action for approval, attachments, IME and cross-thread; separate new task only hints', async () => {
    const { client } = foregroundClient()
    const steerRun = activeRun({ canSteer: true, executionEpoch: 7 })
    const draft = '补充一点：只看桌面'
    const approval = {
      id: 'ap-1', agentRunId: 'run-live', agentId: 'a1', status: 'pending', actionSummary: '动作',
      reason: null, requestedAt: '2026-11-27T10:00:00.000Z', resolvedAt: null, resolutionCode: null, options: []
    }
    const quote = { artifactId: 'a1', version: 1, kind: 'text' as const, text: '原文' }
    const withheld: Array<{ name: string; over: Partial<ViewProps>; thread?: ThreadSnapshot }> = [
      { name: 'approval', thread: singleThread([steerRun], { approvals: [approval] }), over: { draft } },
      { name: 'group chat', thread: snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')], { agentRuns: [steerRun] }), over: { draft } },
      { name: 'attachments', over: { draft, files: [new File(['x'], 'note.txt')] } },
      { name: 'quote', over: { draft, quote, onRemoveQuote: () => {} } },
      { name: 'cross-thread', over: { draft, item: item({ id: 'th-2', threadId: 'th-2', title: '另一个线程' }) } }
    ]
    for (const entry of withheld) {
      const screen = await render(view(client, entry.thread ?? singleThread([steerRun]), [], entry.over))
      try {
        expect(screen.host.querySelector('[data-testid="midturn-action"]'), entry.name).toBeNull()
      } finally {
        await screen.unmount()
      }
    }

    const onSend = vi.fn(), onDraft = vi.fn()
    const imeScreen = await render(view(client, singleThread([steerRun]), [], { draft, onSend, onDraft }))
    try {
      const textarea = imeScreen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
      await act(async () => { textarea.dispatchEvent(new Event('compositionstart', { bubbles: true })) })
      const action = imeScreen.host.querySelector<HTMLButtonElement>('[data-testid="midturn-action"]') as HTMLButtonElement
      await click(action)
      expect(onSend).not.toHaveBeenCalled()
      await act(async () => { textarea.dispatchEvent(new Event('compositionend', { bubbles: true })) })
      await click(action)
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onSend).toHaveBeenCalledWith(expect.objectContaining({ steerTargets: [{ agentRunId: 'run-live', executionEpoch: 7 }] }))
      expect(onDraft).not.toHaveBeenCalled()
    } finally {
      await imeScreen.unmount()
    }

    const separateDraft = '新任务：整理名单'
    const separateSend = vi.fn(), separateDraftChange = vi.fn()
    const separateScreen = await render(view(client, singleThread([steerRun]), [], {
      draft: separateDraft, onSend: separateSend, onDraft: separateDraftChange
    }))
    try {
      expect(separateScreen.host.textContent).toContain('这是另一项任务')
      expect(separateScreen.host.querySelector('[data-testid="midturn-action"]')).toBeNull()
      expect(separateScreen.host.querySelector('[data-testid="midturn-new-task"]')).toBeNull()
      const textarea = separateScreen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
      const enter = await press(textarea, 'Enter')
      expect(enter.defaultPrevented).toBe(true)
      expect(separateSend).toHaveBeenCalledTimes(1)
      expect(separateDraftChange).not.toHaveBeenCalled()
      expect(textarea.value).toBe(separateDraft)
    } finally {
      await separateScreen.unmount()
    }

    const onStartNewTask = vi.fn(), startSend = vi.fn()
    const startScreen = await render(view(client, singleThread([steerRun]), [], {
      draft: separateDraft, onSend: startSend, onStartNewTask
    }))
    try {
      const start = startScreen.host.querySelector<HTMLButtonElement>('[data-testid="midturn-new-task"]')
      expect(start).not.toBeNull()
      await click(start as HTMLButtonElement)
      expect(onStartNewTask).toHaveBeenCalledWith(separateDraft)
      expect(startSend).not.toHaveBeenCalled()
    } finally {
      await startScreen.unmount()
    }

    const progressSend = vi.fn(), progressDraft = vi.fn()
    const progressScreen = await render(view(client, singleThread([steerRun]), [], {
      draft: '目前进度呢？', onSend: progressSend, onDraft: progressDraft
    }))
    try {
      expect(progressScreen.host.querySelector('[data-testid="midturn-action"]')).toBeNull()
      const toggle = progressToggle(progressScreen.host) as HTMLButtonElement
      expect(toggle.textContent).toContain('查看当前进度')
      await click(toggle)
      expect(progressSend).not.toHaveBeenCalled()
      expect(progressDraft).not.toHaveBeenCalled()
      expect((progressScreen.host.querySelector('.ln-composer textarea') as HTMLTextAreaElement).value).toBe('目前进度呢？')
    } finally {
      await progressScreen.unmount()
    }
  })

  it('classifies the five running sentences; chat only brings into foreground without sending', async () => {
    const { client, request, pending } = foregroundClient()
    const steerRun = activeRun({ canSteer: true, executionEpoch: 7 })
    const progressSend = vi.fn(), progressDraft = vi.fn()
    const progressScreen = await render(view(client, singleThread([steerRun]), [], {
      draft: '做到哪里了', onSend: progressSend, onDraft: progressDraft
    }))
    try {
      expect(progressScreen.host.querySelector('[data-testid="midturn-action"]')).toBeNull()
      const toggle = progressToggle(progressScreen.host) as HTMLButtonElement
      expect(toggle.textContent).toContain('查看当前进度')
      await click(toggle)
      expect(progressScreen.host.querySelectorAll('[data-testid="midturn-action"]')).toHaveLength(0)
      expect(progressScreen.host.querySelector('[data-testid="foreground-ask"]')).toBeNull()
      expect(progressScreen.host.querySelectorAll('[data-testid="foreground-open"]')).toHaveLength(1)
      expect(progressSend).not.toHaveBeenCalled()
      expect(progressDraft).not.toHaveBeenCalled()
      expect((progressScreen.host.querySelector('.ln-composer textarea') as HTMLTextAreaElement).value).toBe('做到哪里了')
      await click(toggle)
      expect(progressScreen.host.querySelector('[data-testid="foreground-ask"]')).toBeNull()
      expect(progressSend).not.toHaveBeenCalled()
    } finally {
      await progressScreen.unmount()
    }

    const supplementSend = vi.fn(), supplementDraft = vi.fn(), supplementStop = vi.fn()
    const supplementScreen = await render(view(client, singleThread([steerRun]), [], {
      draft: '顺便兼容一下手机', onSend: supplementSend, onDraft: supplementDraft, onStopRun: supplementStop
    }))
    try {
      const action = supplementScreen.host.querySelector<HTMLButtonElement>('[data-testid="midturn-action"]')
      expect(action?.textContent).toContain('发送补充到当前执行')
      await click(action as HTMLButtonElement)
      expect(supplementSend).toHaveBeenCalledTimes(1)
      expect(supplementSend).toHaveBeenCalledWith(expect.objectContaining({ steerTargets: [{ agentRunId: 'run-live', executionEpoch: 7 }] }))
      expect(supplementStop).not.toHaveBeenCalled()
      expect(supplementDraft).not.toHaveBeenCalled()
    } finally {
      await supplementScreen.unmount()
    }

    const redirectSend = vi.fn(), redirectStop = vi.fn()
    const redirectScreen = await render(view(client, singleThread([steerRun]), [], {
      draft: '不要用这个方案了，换一个', onSend: redirectSend, onStopRun: redirectStop
    }))
    try {
      const action = redirectScreen.host.querySelector<HTMLButtonElement>('[data-testid="midturn-action"]')
      expect(action?.textContent).toContain('发送改向说明（不停止运行）')
      await click(action as HTMLButtonElement)
      expect(redirectSend).toHaveBeenCalledTimes(1)
      expect(redirectSend).toHaveBeenCalledWith(expect.objectContaining({ steerTargets: [{ agentRunId: 'run-live', executionEpoch: 7 }] }))
      expect(redirectStop).not.toHaveBeenCalled()
    } finally {
      await redirectScreen.unmount()
    }

    const separateSend = vi.fn()
    const separateScreen = await render(view(client, singleThread([steerRun]), [], {
      draft: '另外帮我查个东西', onSend: separateSend
    }))
    try {
      expect(separateScreen.host.textContent).toContain('这是另一项任务')
      expect(separateScreen.host.querySelector('[data-testid="midturn-action"]')).toBeNull()
      expect(separateScreen.host.querySelector('[data-testid="midturn-new-task"]')).toBeNull()
      const textarea = separateScreen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
      await press(textarea, 'Enter')
      expect(separateSend).toHaveBeenCalledTimes(1)
      expect(separateSend).toHaveBeenCalledWith(expect.objectContaining({ steerTargets: [{ agentRunId: 'run-live', executionEpoch: 7 }] }))
    } finally {
      await separateScreen.unmount()
    }

    const chatSend = vi.fn(), chatDraft = vi.fn()
    const chatScreen = await render(view(client, singleThread([steerRun]), [], {
      draft: '今天心情不太好', onSend: chatSend, onDraft: chatDraft
    }))
    try {
      expect(chatScreen.host.textContent).toContain('这是闲聊，可带入前台快问，不会发送。')
      expect(chatScreen.host.querySelector('[data-testid="midturn-action"]')).toBeNull()
      expect(chatScreen.host.querySelector('[data-testid="midturn-new-task"]')).toBeNull()
      const bring = chatScreen.host.querySelector<HTMLButtonElement>('[data-testid="midturn-foreground"]')
      expect(bring).not.toBeNull()
      await click(bring as HTMLButtonElement)
      expect(chatSend).not.toHaveBeenCalled()
      expect(chatDraft).not.toHaveBeenCalled()
      expect(pending).toHaveLength(0)
      expect(request.mock.calls.map(call => call[0])).not.toContain('chat.muse.fastloop')
      expect(askSection(chatScreen.host)).not.toBeNull()
      expect(askInput(chatScreen.host).value).toBe('今天心情不太好')
      expect(progressToggle(chatScreen.host)?.getAttribute('aria-expanded')).toBe('true')
      await typeInto(askInput(chatScreen.host), '保留独立输入')
      await leaveAsk(chatScreen.host)
      await click(chatScreen.host.querySelector<HTMLButtonElement>('[data-testid="midturn-foreground"]')!)
      expect(askInput(chatScreen.host).value).toBe('保留独立输入')
      expect(pending).toHaveLength(0)
      await leaveAsk(chatScreen.host)
      const textarea = chatScreen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
      const enter = await press(textarea, 'Enter')
      expect(enter.defaultPrevented).toBe(true)
      expect(chatSend).toHaveBeenCalledTimes(1)
      expect(chatDraft).not.toHaveBeenCalled()
    } finally {
      await chatScreen.unmount()
    }
  })

  it('keeps supplement/redirect and onStartNewTask effective only for a matching steer target', async () => {
    const { client } = foregroundClient()
    const onStartNewTask = vi.fn(), onSend = vi.fn()
    const noSteer = activeRun({ executionEpoch: 7 })
    for (const draft of ['顺便兼容一下手机', '不要用这个方案了，换一个']) {
      const screen = await render(view(client, singleThread([noSteer]), [], { draft, onSend, onStartNewTask }))
      try {
        expect(screen.host.querySelector('[data-testid="midturn-action"]'), draft).toBeNull()
      } finally {
        await screen.unmount()
      }
    }
    const noMatch = await render(view(client, singleThread([noSteer]), [], {
      draft: '另外帮我查个东西', files: [new File(['x'], 'note.txt')], onStartNewTask
    }))
    try {
      expect(noMatch.host.querySelector('[data-testid="midturn-new-task"]')).toBeNull()
    } finally {
      await noMatch.unmount()
    }
    const other = await render(view(client, singleThread([noSteer]), [], { draft: '今天心情不太好', onStartNewTask }))
    try {
      expect(other.host.querySelector('[data-testid="midturn-new-task"]')).toBeNull()
    } finally {
      await other.unmount()
    }
    const matched = await render(view(client, singleThread([noSteer]), [], { draft: '另外帮我查个东西', onStartNewTask }))
    try {
      const button = matched.host.querySelector<HTMLButtonElement>('[data-testid="midturn-new-task"]')
      expect(button).not.toBeNull()
      await click(button as HTMLButtonElement)
      expect(onStartNewTask).toHaveBeenCalledWith('另外帮我查个东西')
    } finally {
      await matched.unmount()
    }
  })

  it('keeps quick ask beside multiple healthy root tasks while withholding it for every unready case', async () => {
    const { client } = foregroundClient()
    const ready = await render(view(client, singleThread([activeRun(), activeRun({ id: 'run-2' })]) , [], { draft: '补充：看桌面' }))
    try {
      expect(progressToggle(ready.host)).not.toBeNull()
      await click(progressToggle(ready.host) as HTMLButtonElement)
      await enterAsk(ready.host)
      expect(askSection(ready.host)).not.toBeNull()
      expect(ready.host.querySelectorAll('[data-testid="foreground-ask"]')).toHaveLength(1)
      expect(ready.host.querySelector('[data-testid="midturn-action"]')).toBeNull()
    } finally { await ready.unmount() }
    const cases: Array<{ name: string; thread: ThreadSnapshot; over?: Partial<ViewProps> }> = [
      { name: 'group chat', thread: snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')], { agentRuns: [activeRun()] }) },
      { name: 'only a2a child', thread: singleThread([activeRun({ invocationKind: 'a2a', a2aDepth: 1, a2aParentAgentRunId: 'root' })]) },
      { name: 'no active run', thread: singleThread([]) },
      { name: 'thread mismatch', thread: singleThread(), over: { item: item({ id: 'th-2', threadId: 'th-2', title: '另一个线程' }) } },
      { name: 'waiting approval', thread: singleThread([activeRun({ status: 'waiting', waitReason: 'approval' })]) },
      { name: 'queued', thread: singleThread([activeRun({ status: 'queued' })]) },
      { name: 'stopping', thread: singleThread(), over: { stoppingRunIds: ['run-live'] } },
      { name: 'cancel requested', thread: singleThread([activeRun({ cancelRequestedAt: '2026-11-27T10:00:05.000Z' })]) }
    ]
    for (const entry of cases) {
      const screen = await render(view(client, entry.thread, [], entry.over))
      try {
        const toggle = progressToggle(screen.host)
        if (toggle) await click(toggle)
        expect(askSection(screen.host), entry.name).toBeNull()
        expect(screen.host.querySelector('[data-testid="foreground-open"]'), entry.name).toBeNull()
      } finally {
        await screen.unmount()
      }
    }
  })

  it('offers real route switches for multiple roots without auto-send, draft loss or unsafe drafts', async () => {
    const { client, request, pending } = foregroundClient()
    const onSend = vi.fn(), onDraft = vi.fn(), onStartNewTask = vi.fn(), onStopRun = vi.fn()
    const roots = [activeRun({ canSteer: true, executionEpoch: 7 }), activeRun({ id: 'run-2', canSteer: false, executionEpoch: 3 })]
    const screen = await render(view(client, singleThread(roots), [], {
      draft: '补充：只看桌面', onSend, onDraft, onStartNewTask, onStopRun
    }))
    try {
      await click(progressToggle(screen.host) as HTMLButtonElement)
      await enterAsk(screen.host)
      expect(screen.host.querySelector('[data-testid="midturn-action"]')).toBeNull()
      expect(screen.host.querySelector('[data-testid="foreground-mode-supplement"]')?.hasAttribute('disabled')).toBe(true)
      const mode = (id: string) => screen.host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`) as HTMLButtonElement
      await click(mode('foreground-mode-new-task'))
      expect(onStartNewTask).toHaveBeenCalledTimes(1)
      expect(onStartNewTask).toHaveBeenCalledWith('补充：只看桌面')
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm-button"]')).toBeNull()
      expect(pending).toHaveLength(0)
      expect(onSend).not.toHaveBeenCalled()
      expect(onDraft).not.toHaveBeenCalled()
      const textarea = screen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
      expect(textarea.value).toBe('补充：只看桌面')
      const enter = await press(textarea, 'Enter')
      expect(enter.defaultPrevented).toBe(true)
      expect(onSend).toHaveBeenCalledTimes(1)
      await enterAsk(screen.host)
      await click(mode('foreground-mode-ask'))
      await typeInto(askInput(screen.host), '后台还好吗？')
      await press(askInput(screen.host), 'Enter')
      expect(pending).toHaveLength(1)
      expect(request.mock.calls.map(call => call[0])).not.toContain('thread.messages.send')
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onDraft).not.toHaveBeenCalled()
      expect(onStopRun).not.toHaveBeenCalled()
    } finally { await screen.unmount() }

    const single = [activeRun({ canSteer: true, executionEpoch: 7 })]
    const blockedCases: Array<[string, Partial<ViewProps>]> = [
      ['quote', { draft: '补充：看桌面', quote: { artifactId: 'a1', version: 1, kind: 'text', text: '原文' }, onRemoveQuote: () => {} }],
      ['attachment', { draft: '补充：看桌面', files: [new File(['x'], 'note.txt')] }]
    ]
    for (const [name, over] of blockedCases) {
      const blocked = await render(view(client, singleThread(single), [], { ...over, onSend, onStartNewTask }))
      try {
        const toggle = progressToggle(blocked.host)
        if (toggle) await click(toggle)
        expect(askSection(blocked.host), name).toBeNull()
        expect(blocked.host.querySelector('[data-testid="foreground-open"]'), name).toBeNull()
        expect(blocked.host.querySelector('[data-testid="foreground-mode-new-task"]'), name).toBeNull()
      } finally { await blocked.unmount() }
    }

    for (const draft of ['@Nova 补充：看桌面', '＠Nova 补充：看桌面']) {
      const mentionSend = vi.fn(), mentionStart = vi.fn()
      const mention = await render(view(client, singleThread(single), [], {
        draft, onSend: mentionSend, onStartNewTask: mentionStart
      }))
      try {
        await click(progressToggle(mention.host) as HTMLButtonElement)
        await enterAsk(mention.host)
        const mode = (id: string) => mention.host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`) as HTMLButtonElement
        expect(mode('foreground-mode-supplement').disabled, draft).toBe(false)
        expect(mode('foreground-mode-new-task').disabled, draft).toBe(false)
        expect(mention.host.querySelector('[data-testid="foreground-ask-import"]'), draft).not.toBeNull()
        await click(mode('foreground-mode-supplement'))
        expect(mention.host.querySelector('[data-testid="foreground-route-confirm-button"]'), draft).not.toBeNull()
        expect(mentionSend, draft).not.toHaveBeenCalled()
        await click(mode('foreground-mode-ask'))
        await click(mode('foreground-mode-new-task'))
        expect(mentionStart, draft).toHaveBeenCalledTimes(1)
        expect(mentionStart, draft).toHaveBeenCalledWith(draft)
        expect(mentionSend, draft).not.toHaveBeenCalled()
        expect(mention.host.querySelector('[data-testid="foreground-ask"]'), draft).toBeNull()
      } finally { await mention.unmount() }
    }

    const supplementSend = vi.fn(), start = vi.fn()
    const supp = await render(view(client, singleThread(single), [], {
      draft: '补充：看桌面', onSend: supplementSend, onStartNewTask: start
    }))
    try {
      await click(progressToggle(supp.host) as HTMLButtonElement)
      await enterAsk(supp.host)
      const mode = (id: string) => supp.host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`) as HTMLButtonElement
      await click(mode('foreground-mode-supplement'))
      expect(supplementSend).not.toHaveBeenCalled()
      await click(supp.host.querySelector<HTMLButtonElement>('[data-testid="foreground-route-confirm-button"]') as HTMLButtonElement)
      expect(supplementSend).toHaveBeenCalledWith(expect.objectContaining({ steerTargets: [{ agentRunId: 'run-live', executionEpoch: 7 }] }))
      expect(start).not.toHaveBeenCalled()
    } finally { await supp.unmount() }
  })

  it('does not auto-append supplement without an exact target while one-click new-task and normal Enter delivery stay separate', async () => {
    const { client, pending } = foregroundClient()
    const onSend = vi.fn(), onStartNewTask = vi.fn(), onDraft = vi.fn()
    const noSteer = activeRun({ executionEpoch: 0 })
    const screen = await render(view(client, singleThread([noSteer]), [], {
      draft: '补充：看桌面', onSend, onStartNewTask, onDraft
    }))
    try {
      await click(progressToggle(screen.host) as HTMLButtonElement)
      await enterAsk(screen.host)
      const supplement = screen.host.querySelector<HTMLButtonElement>('[data-testid="foreground-mode-supplement"]') as HTMLButtonElement
      expect(supplement.disabled).toBe(true)
      await click(supplement)
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm"]')).toBeNull()
      expect(onStartNewTask).not.toHaveBeenCalled()
      expect(pending).toHaveLength(0)
      const newTask = screen.host.querySelector<HTMLButtonElement>('[data-testid="foreground-mode-new-task"]') as HTMLButtonElement
      expect(newTask.disabled).toBe(false)
      expect(newTask.hasAttribute('aria-pressed')).toBe(false)
      await click(newTask)
      expect(onStartNewTask).toHaveBeenCalledTimes(1)
      expect(onStartNewTask).toHaveBeenCalledWith('补充：看桌面')
      expect(onSend).not.toHaveBeenCalled()
      expect(onDraft).not.toHaveBeenCalled()
      expect(screen.host.querySelector('[data-testid="foreground-ask"]')).toBeNull()
      const textarea = screen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
      const enter = await press(textarea, 'Enter')
      expect(enter.defaultPrevented).toBe(true)
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onSend).toHaveBeenCalledWith(undefined)
      expect(onDraft).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })

  it('allows an isolated quick ask while an ordinary send is in flight and keeps Enter single-shot', async () => {
    const { client, request, pending } = foregroundClient()
    const onSend = vi.fn(), onDraft = vi.fn(), onStartNewTask = vi.fn(), onStopRun = vi.fn()
    const roots = [activeRun({ canSteer: true, executionEpoch: 7 }), activeRun({ id: 'run-2', canSteer: false, executionEpoch: 3 })]
    const screen = await render(view(client, singleThread(roots), [], {
      draft: '主草稿：补充到当前执行', sending: true, onSend, onDraft, onStartNewTask, onStopRun
    }))
    try {
      await click(progressToggle(screen.host) as HTMLButtonElement)
      await enterAsk(screen.host)
      expect(askSection(screen.host)).not.toBeNull()
      expect(askInput(screen.host).value).toBe('')
      expect(screen.host.querySelector('[data-testid="foreground-ask-import"]')).toBeNull()
      const mode = (id: string) => screen.host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`) as HTMLButtonElement
      expect(mode('foreground-mode-supplement').disabled).toBe(true)
      expect(mode('foreground-mode-new-task').disabled).toBe(true)
      await click(mode('foreground-mode-new-task'))
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm-button"]')).toBeNull()
      expect(onStartNewTask).not.toHaveBeenCalled()

      await typeInto(askInput(screen.host), '快问：后台还好吗？')
      const askEnter = await press(askInput(screen.host), 'Enter')
      expect(askEnter.defaultPrevented).toBe(true)
      expect(pending).toHaveLength(1)
      expect(pending[0]?.args).toEqual({ threadId: 'th-1', question: '快问：后台还好吗？', effort: 'off', isolate: true })
      expect(request.mock.calls.map(call => call[0])).not.toContain('thread.messages.send')
      expect(onSend).not.toHaveBeenCalled()
      expect(onDraft).not.toHaveBeenCalled()
      expect(onStartNewTask).not.toHaveBeenCalled()
      expect(onStopRun).not.toHaveBeenCalled()

      await leaveAsk(screen.host)
      const textarea = screen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
      const sendEnter = await press(textarea, 'Enter')
      expect(sendEnter.defaultPrevented).toBe(true)
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(pending).toHaveLength(1)
      expect(textarea.value).toBe('主草稿：补充到当前执行')
      expect(onDraft).not.toHaveBeenCalled()

      await settlePending(pending[0]!, { isolated: true, threadId: 'th-1', text: '独立快答一', reasoning: '不可见推理' })
      await enterAsk(screen.host)
      expect(askAnswer(screen.host)?.textContent).toBe('独立快答一')
      expect(screen.host.textContent).not.toContain('不可见推理')
      await leaveAsk(screen.host)
      expect((screen.host.querySelector('.ln-composer textarea') as HTMLTextAreaElement).value).toBe('主草稿：补充到当前执行')
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onStopRun).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })

  it('allows an independent quick ask while an ordinary receipt is unconfirmed and keeps Enter single-shot', async () => {
    const { client, request, pending } = foregroundClient()
    const onSend = vi.fn(), onDraft = vi.fn(), onStartNewTask = vi.fn(), onStopRun = vi.fn()
    const outgoing: OutgoingSend[] = [{
      localId: 'out-1', originKey: 'th-1', itemId: 'th-1', threadId: 'th-1', agentId: 'a1',
      draft: { text: '原发送正文', files: [] }, consume: true, status: 'sending',
      threadMessageId: null, baselineIds: [], createdAt: '2026-12-27T00:00:00.000Z'
    }]
    const screen = await render(view(client, singleThread(), [], {
      draft: '主草稿：只看桌面', outgoing, pendingConfirmationIds: ['out-1'],
      onSend, onDraft, onStartNewTask, onStopRun
    }))
    try {
      expect(screen.host.textContent).toContain('待确认…')
      await click(progressToggle(screen.host) as HTMLButtonElement)
      await enterAsk(screen.host)
      expect(askSection(screen.host)).not.toBeNull()
      expect(askInput(screen.host).value).toBe('')
      expect(screen.host.querySelector('[data-testid="foreground-ask-import"]')).toBeNull()
      const mode = (id: string) => screen.host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`) as HTMLButtonElement
      expect(mode('foreground-mode-supplement').disabled).toBe(true)
      expect(mode('foreground-mode-new-task').disabled).toBe(true)
      await click(mode('foreground-mode-supplement'))
      await click(mode('foreground-mode-new-task'))
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm-button"]')).toBeNull()
      expect(screen.host.querySelector('[data-testid="midturn-action"]')).toBeNull()
      expect(onStartNewTask).not.toHaveBeenCalled()
      expect(onSend).not.toHaveBeenCalled()

      await typeInto(askInput(screen.host), '快问：回执到了吗？')
      await press(askInput(screen.host), 'Enter')
      expect(pending).toHaveLength(1)
      expect(pending[0]?.args).toEqual({ threadId: 'th-1', question: '快问：回执到了吗？', effort: 'off', isolate: true })
      expect(request.mock.calls.map(call => call[0])).not.toContain('thread.messages.send')
      expect(request.mock.calls.map(call => call[0])).not.toContain('chat.muse.inbox')
      expect(onSend).not.toHaveBeenCalled()
      expect(onDraft).not.toHaveBeenCalled()
      expect(onStopRun).not.toHaveBeenCalled()
      expect(askAnswer(screen.host)).toBeNull()

      await settlePending(pending[0]!, { isolated: true, threadId: 'th-1', text: '独立快答二' })
      expect(askAnswer(screen.host)?.textContent).toBe('独立快答二')
      expect(screen.host.textContent).not.toContain('原发送正文')

      await leaveAsk(screen.host)
      const textarea = screen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
      const enter = await press(textarea, 'Enter')
      expect(enter.defaultPrevented).toBe(true)
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(pending).toHaveLength(1)
      expect(textarea.value).toBe('主草稿：只看桌面')
      expect(onDraft).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })

  describe('group parallel targets', () => {
    const openParallel = async (host: HTMLElement) => {
      const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="并行交给…"]') as HTMLButtonElement
      expect(trigger).not.toBeNull()
      await click(trigger)
    }
    const option = (host: HTMLElement, agentId: string) =>
      host.querySelector<HTMLButtonElement>(`[data-slot="parallel-targets"] [data-agent-id="${agentId}"]`) as HTMLButtonElement
    const confirm = (host: HTMLElement) =>
      host.querySelector<HTMLButtonElement>('[data-testid="parallel-confirm"]') as HTMLButtonElement

    it('enters the earlier panel, moves focus without selecting and restores the trigger on Escape or cancel', async () => {
      const { client } = fakeClient()
      const onSend = vi.fn()
      const screen = await render(view(client, groupThread(), [], { draft: '保留草稿', onSend }))
      try {
        const trigger = screen.host.querySelector<HTMLButtonElement>('button[aria-label="并行交给…"]')!
        await focus(trigger)
        await click(trigger)
        const first = option(screen.host, 'a1'), second = option(screen.host, 'a2')
        expect(document.activeElement).toBe(first)
        expect((await press(first, 'Tab')).defaultPrevented).toBe(false)
        await click(first)
        await press(first, 'ArrowDown')
        expect(document.activeElement).toBe(second)
        expect(second.getAttribute('aria-checked')).toBe('false')
        await click(second)
        expect(document.activeElement).toBe(second)
        expect(confirm(screen.host).disabled).toBe(false)
        expect((await press(second, 'Escape')).defaultPrevented).toBe(true)
        expect(document.activeElement).toBe(trigger)
        expect(confirm(screen.host)).toBeNull()
        await click(trigger)
        expect(confirm(screen.host).disabled).toBe(true)
        await click(screen.host.querySelector<HTMLButtonElement>('[data-testid="parallel-cancel"]')!)
        expect(document.activeElement).toBe(trigger)
        expect(confirm(screen.host)).toBeNull()
        expect(screen.host.querySelectorAll('.ln-composer textarea')).toHaveLength(1)
        expect(screen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea')?.value).toBe('保留草稿')
        expect(onSend).not.toHaveBeenCalled()
      } finally { await screen.unmount() }
    })

    it('sends exactly one deduped list on explicit confirm, clears picks, and never resends on second click', async () => {
      const { client } = fakeClient()
      const onSend = vi.fn()
      const screen = await render(view(client, groupThread(), [], { draft: '并行调研两条路线', onSend }))
      try {
        await openParallel(screen.host)
        expect(confirm(screen.host).disabled).toBe(true)
        await click(option(screen.host, 'a2'))
        expect(confirm(screen.host).disabled).toBe(true)
        await click(option(screen.host, 'a1'))
        expect(confirm(screen.host).disabled).toBe(false)
        await click(option(screen.host, 'a2'))
        await click(option(screen.host, 'a2'))
        expect(confirm(screen.host).disabled).toBe(false)
        const button = confirm(screen.host)
        await click(button)
        expect(onSend).toHaveBeenCalledTimes(1)
        expect(onSend).toHaveBeenCalledWith({
          memberAgentIds: ['a1', 'a2'], allMembers: false,
          mentions: [{ agentId: 'a1', displayName: 'Nova' }, { agentId: 'a2', displayName: 'Iris' }]
        })
        expect(screen.host.querySelector('[data-slot="parallel-targets"]')).toBeNull()
        expect(document.activeElement).toBe(screen.host.querySelector('.ln-composer textarea'))
        await click(button)
        expect(onSend).toHaveBeenCalledTimes(1)
        await openParallel(screen.host)
        expect(screen.host.querySelectorAll('[data-slot="parallel-targets"] [aria-checked="true"]')).toHaveLength(0)
        expect(confirm(screen.host).disabled).toBe(true)
      } finally { await screen.unmount() }
    })

    it('keeps ordinary Enter as a normal single send even while parallel picks are open', async () => {
      const { client } = fakeClient()
      const onSend = vi.fn()
      const screen = await render(view(client, groupThread(), [], { draft: '普通群消息', onSend }))
      try {
        await openParallel(screen.host)
        await click(option(screen.host, 'a1'))
        await click(option(screen.host, 'a2'))
        const textarea = screen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
        const enter = await press(textarea, 'Enter')
        expect(enter.defaultPrevented).toBe(true)
        expect(onSend).toHaveBeenCalledTimes(1)
        expect(onSend).toHaveBeenCalledWith({ memberAgentIds: [], allMembers: false, mentions: [] })
        expect(screen.host.querySelector('[data-slot="parallel-targets"]')).toBeNull()
      } finally { await screen.unmount() }
    })

    it('clears picks on thread, client, loading and same-thread roster changes', async () => {
      const first = fakeClient(), second = fakeClient()
      const screen = await render(view(first.client, groupThread(), [], { draft: '并行调研', onSend: vi.fn() }))
      try {
        await openParallel(screen.host)
        await click(option(screen.host, 'a1'))
        await click(option(screen.host, 'a2'))
        expect(confirm(screen.host).disabled).toBe(false)
        await screen.rerender(view(first.client, groupThread(), [], { draft: '并行调研', loading: true, onSend: vi.fn() }))
        expect(screen.host.querySelector('[data-slot="parallel-targets"]')).toBeNull()
        await screen.rerender(view(first.client, groupThread(), [], { draft: '并行调研', onSend: vi.fn() }))
        await openParallel(screen.host)
        expect(confirm(screen.host).disabled).toBe(true)
        await click(option(screen.host, 'a1'))
        await click(option(screen.host, 'a2'))
        expect(confirm(screen.host).disabled).toBe(false)
        const other = { ...groupThread(), thread: { ...groupThread().thread, id: 'th-2' } }
        await screen.rerender(view(first.client, other, [], { item: item({ id: 'th-2', threadId: 'th-2' }), draft: '并行调研', onSend: vi.fn() }))
        expect(screen.host.querySelector('[data-slot="parallel-targets"]')).toBeNull()
        await screen.rerender(view(first.client, groupThread(), [], { draft: '并行调研', onSend: vi.fn() }))
        await openParallel(screen.host)
        expect(confirm(screen.host).disabled).toBe(true)
        await click(option(screen.host, 'a1'))
        await click(option(screen.host, 'a2'))
        expect(confirm(screen.host).disabled).toBe(false)
        await screen.rerender(view(second.client, groupThread(), [], { draft: '并行调研', onSend: vi.fn() }))
        expect(screen.host.querySelector('[data-slot="parallel-targets"]')).toBeNull()
        await openParallel(screen.host)
        expect(confirm(screen.host).disabled).toBe(true)
        await click(option(screen.host, 'a1'))
        await click(option(screen.host, 'a2'))
        const renamed = snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris'), { ...member('a4', 'Mira'), membershipStatus: 'active' }])
        await screen.rerender(view(second.client, renamed, [], { draft: '并行调研', agents: [nova, iris, agent('a4', 'Mira')], onSend: vi.fn() }))
        expect(screen.host.querySelector('[data-slot="parallel-targets"]')).toBeNull()
        await openParallel(screen.host)
        expect(confirm(screen.host).disabled).toBe(true)
        expect(screen.host.querySelectorAll('[data-slot="parallel-targets"] [aria-checked="true"]')).toHaveLength(0)
      } finally { await screen.unmount() }
    })

    it('rejects unsafe drafts and states: @, quote, attachments, IME, active run, pending confirmation, single member, cross-thread, duplicate names', async () => {
      const { client } = fakeClient()
      const onSend = vi.fn()
      const leaving = groupThread()
      leaving.members[1]!.leaveRequestedAt = '2026-12-01T00:00:00Z'
      const cases: Array<{ name: string; thread?: ThreadSnapshot; over: Partial<ViewProps> }> = [
        { name: 'leave requested', thread: leaving, over: {} },
        { name: '@ mention', over: { draft: '@Nova 并行' } },
        { name: 'empty draft', over: { draft: '   ' } },
        { name: 'send error', over: { error: '发送失败' } },
        { name: 'quote', over: { draft: '并行', quote: { artifactId: 'a1', version: 1, kind: 'text', text: '引用' }, onRemoveQuote: () => {} } },
        { name: 'attachments', over: { draft: '并行', files: [new File(['x'], 'a.txt')] } },
        { name: 'active run', thread: snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')], { agentRuns: [run({ status: 'running', endedAt: null, canSteer: true, executionEpoch: 7 })] }), over: { draft: '并行' } },
        { name: 'sending', over: { draft: '并行', sending: true } },
        { name: 'pending confirmation', over: { draft: '并行', pendingConfirmationIds: ['out-1'] } },
        { name: 'single member', thread: snapshot('单聊', [member('a1', 'Nova')]), over: { draft: '并行' } },
        { name: 'cross-thread', over: { item: item({ id: 'th-2', threadId: 'th-2' }), draft: '并行' } },
        { name: 'duplicate membership id', thread: snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris'), member('a2', 'Mira')]), over: {} },
        { name: 'ambiguous snapshot only', thread: snapshot('发版群', [member('a1', 'Nova'), member('a2', ' nova ')]), over: {} },
        { name: 'duplicate names', thread: snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Nova')]), over: { draft: '并行', agents: [nova, agent('a2', 'Nova')] } },
        { name: 'ambiguous name case', thread: snapshot('发版群', [member('a1', 'Nova'), member('a2', ' nova ')]), over: { draft: '并行', agents: [nova, agent('a2', ' nova ')] } }
      ]
      for (const entry of cases) {
        const screen = await render(view(client, entry.thread ?? groupThread(), [], { draft: '并行', onSend, ...entry.over }))
        try {
          const trigger = screen.host.querySelector<HTMLButtonElement>('button[aria-label="并行交给…"]')
          if (entry.name === 'single member') expect(trigger).toBeNull()
          else await openParallel(screen.host)
          if (entry.name === 'attachments' || entry.name === 'sending' || entry.name === 'pending confirmation' || entry.name === 'active run' || entry.name === 'cross-thread') {
            expect(confirm(screen.host).disabled, entry.name).toBe(true)
          }
          // 选够两位后仍须拒绝，不能只测初始的「未勾选」禁用态。
          if (entry.name !== 'single member') {
            await click(option(screen.host, 'a1'))
            await click(option(screen.host, 'a2'))
            expect(confirm(screen.host).disabled, entry.name).toBe(true)
            await click(confirm(screen.host))
            expect(onSend, entry.name).not.toHaveBeenCalled()
            expect(screen.host.querySelector('[data-slot="parallel-targets"]'), entry.name).not.toBeNull()
          }
        } finally { await screen.unmount() }
      }
      const imeScreen = await render(view(client, groupThread(), [], { draft: '并行', onSend }))
      try {
        await openParallel(imeScreen.host)
        await click(option(imeScreen.host, 'a1'))
        await click(option(imeScreen.host, 'a2'))
        const textarea = imeScreen.host.querySelector<HTMLTextAreaElement>('.ln-composer textarea') as HTMLTextAreaElement
        await act(async () => { textarea.dispatchEvent(new Event('compositionstart', { bubbles: true })) })
        expect(confirm(imeScreen.host).disabled).toBe(true)
        expect((await press(textarea, 'Escape')).defaultPrevented).toBe(false)
        await click(confirm(imeScreen.host))
        expect(onSend).not.toHaveBeenCalled()
        await act(async () => { textarea.dispatchEvent(new Event('compositionend', { bubbles: true })) })
        expect(confirm(imeScreen.host).disabled).toBe(false)
      } finally { await imeScreen.unmount() }

      const loadingScreen = await render(view(client, groupThread(), [], { draft: '并行', loading: true, onSend }))
      try {
        await openParallel(loadingScreen.host)
        await click(option(loadingScreen.host, 'a1'))
        await click(option(loadingScreen.host, 'a2'))
        expect(confirm(loadingScreen.host).disabled).toBe(true)
        await click(confirm(loadingScreen.host))
        expect(onSend).not.toHaveBeenCalled()
      } finally { await loadingScreen.unmount() }
    })

    it('never revives old picks when a same-id membership or profile changes and then returns', async () => {
      const { client } = fakeClient()
      const thread = groupThread(), props = { draft: '并行调研', onSend: vi.fn() }
      const changed = (patch: Partial<ThreadSnapshot['members'][number]>) => ({
        ...thread, members: thread.members.map(row => row.agentId === 'a2' ? { ...row, ...patch } : row)
      })
      const updates: Partial<ViewProps>[] = [
        { snapshot: changed({ leaveRequestedAt: '2026-12-01T00:00:00Z' }) },
        { snapshot: changed({ profilePresence: 'removed' }) }, { snapshot: changed({ version: 2 }) },
        { snapshot: { ...thread, thread: { ...thread.thread, membershipGeneration: 2 } } },
        { agents: [nova, { ...iris, presence: 'removed' }] }, { agents: [nova, { ...iris, version: 2 }] },
        { agents: [nova, { ...iris, displayName: '新名字' }] }
      ]
      const screen = await render(view(client, thread, [], props))
      try {
        for (const update of updates) {
          await openParallel(screen.host)
          await click(option(screen.host, 'a1'))
          await click(option(screen.host, 'a2'))
          expect(confirm(screen.host).disabled).toBe(false)
          await screen.rerender(view(client, thread, [], { ...props, ...update }))
          expect(confirm(screen.host)).toBeNull()
          await screen.rerender(view(client, thread, [], props))
          expect(confirm(screen.host)).toBeNull()
          expect(props.onSend).not.toHaveBeenCalled()
        }
      } finally { await screen.unmount() }
    })

    it('rejects the whole send when a picked member is removed instead of dropping them silently', async () => {
      const { client } = fakeClient()
      const onSend = vi.fn()
      const three = snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris'), member('a3', 'Mira')])
      const screen = await render(view(client, three, [], { draft: '并行调研', agents: [nova, iris, agent('a3', 'Mira')], onSend }))
      try {
        await openParallel(screen.host)
        await click(option(screen.host, 'a1'))
        await click(option(screen.host, 'a2'))
        await click(option(screen.host, 'a3'))
        expect(confirm(screen.host).disabled).toBe(false)
        const narrowed = snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris'), { ...member('a3', 'Mira'), membershipStatus: 'removed' }])
        await screen.rerender(view(client, narrowed, [], { draft: '并行调研', agents: [nova, iris, agent('a3', 'Mira')], onSend }))
        expect(screen.host.querySelector('[data-slot="parallel-targets"]')).toBeNull()
        expect(onSend).not.toHaveBeenCalled()
      } finally { await screen.unmount() }
    })

    it('renders the trigger only inside the footer icon row', async () => {
      const { client } = fakeClient()
      const screen = await render(view(client, groupThread(), [], { draft: '并行调研' }))
      try {
        const left = screen.host.querySelector('.ln-composer-left') as HTMLElement
        const buttons = Array.from(left.querySelectorAll<HTMLButtonElement>('.ln-icon-button'))
        expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(expect.arrayContaining(['提及助手', '并行交给…', '添加附件，也可以直接粘贴图片']))
        expect(left.contains(screen.host.querySelector('.ln-composer textarea'))).toBe(false)
        expect(screen.host.querySelectorAll('.ln-composer-footer .ln-send-button')).toHaveLength(1)
        expect(screen.host.querySelectorAll('[data-slot="parallel-targets"]')).toHaveLength(0)
        const trigger = buttons.find(button => button.getAttribute('aria-label') === '并行交给…') as HTMLButtonElement
        expect(trigger.getAttribute('data-icon')).toBe('people')
        expect(trigger.classList.contains('is-active')).toBe(false)
        await click(trigger)
        expect(trigger.classList.contains('is-active')).toBe(true)
        expect(screen.host.querySelector('[data-slot="parallel-targets"]')).not.toBeNull()
      } finally { await screen.unmount() }
    })
  })
})
