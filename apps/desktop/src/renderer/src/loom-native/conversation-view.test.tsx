// @vitest-environment happy-dom
import { act, Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ThreadClientProvider, type ThreadClient } from '../camp-client'
import { botAccentColor } from '../default-bot-avatar'
import type { SpeechRecognitionEventLike } from './voice-draft'
import type { AgentProfile, ConversationItem, ThreadSnapshot } from './types'
import { botMemberAvatarRef, type ActionApprovalView, type DomainEventView, type LoomArtifact, type LoomCandidate, type MissionRecord } from '@contracts'
import { ApprovalRequestCard, ConversationView } from './ConversationView'
import { ArtifactQuoteChip } from './ArtifactQuote'
import type { WorkBundle } from './types'
import type { OutgoingSend } from './outgoing-sends'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../MemberAvatar', async () => {
  const { createElement: h } = await import('react')
  return {
    MemberAvatar: vi.fn((props: { agentId: string; livingState?: string; idleAnimated?: boolean; pokeable?: boolean }) =>
      h('span', { className: 'member-avatar', 'data-agent': props.agentId, 'data-face': props.livingState,
        'data-animated': props.idleAnimated || undefined, 'data-pokeable': props.pokeable || undefined }))
  }
})

type TestButton = ReactElement<{ onClick?(): void; disabled?: boolean; children?: ReactNode; 'aria-label'?: string }>

function elements(node: ReactNode): ReactElement[] {
  if (!isValidElement(node)) return []
  const children = (node.props as { children?: ReactNode }).children
  return [node, ...Children.toArray(children).flatMap(elements)]
}

function buttons(node: ReactNode): TestButton[] {
  return elements(node).filter((element): element is TestButton => element.type === 'button')
}

const agent = (agentId: string, displayName: string): AgentProfile =>
  ({ agentId, displayName, avatarRef: null, teamRole: '助手', runtimeConfiguration: null,
    runtimeReadiness: { status: 'runtime_not_configured', blockers: [] } } as unknown as AgentProfile)
const member = (agentId: string, displayName: string) =>
  ({ agentId, displayName, avatarRef: null, teamRole: '助手', profilePresence: 'present', membershipStatus: 'active' })
const nova = agent('a1', 'Nova')
const iris = agent('a2', 'Iris')

const snapshot = (title: string, members: ReturnType<typeof member>[]): ThreadSnapshot => ({
  schemaVersion: 9,
  throughGlobalSequence: 1,
  thread: {
    id: 'th-1', title, defaultLeadAgentId: members[0]?.agentId ?? null,
    projectPath: '/repo/app', projectBindingKind: 'directory', version: 1
  },
  members,
  membershipReconciliations: [], tasksEnabled: false, tasks: [], memberCreations: [],
  messages: [], messageDeliveries: [], turns: [], agentRuns: [], executionEvidence: [],
  agentRunFileChanges: [], agentRunImages: [], approvals: [], contextManifests: [], actions: [], timeline: []
} as unknown as ThreadSnapshot)

const item = (over: Partial<ConversationItem> = {}): ConversationItem => ({
  id: 'th-1', title: '发版群', subtitle: '', agentId: 'a1', threadId: 'th-1',
  missionId: null, unread: false, updatedAt: null, ...over
})

// Browser mounts must supply a client, even for a cold tool window rendered to static markup.
const testClient = { request: async (method: string, args: { threadId: string; agentRunId: string }) => {
  if (method === 'preferences.tasks.get') return { enabled: false, headsUpAfterSequence: 0, observedThroughChangeSequence: 0 }
  if (method === 'agentRunExecution.page') return {
    schemaVersion: 3, threadId: args.threadId, agentRunId: args.agentRunId, blocks: [], activeBlocks: [],
    requestedBeforeSequence: null, requestedAfterSequence: null, nextBeforeSequence: null, nextAfterSequence: null,
    throughSequence: 0, throughChangeSequence: 0, hasMore: false
  }
  throw new Error(`Unexpected request: ${method}`)
} } as unknown as ThreadClient

type ViewProps = Parameters<typeof ConversationView>[0]
const viewElement = (thread: ThreadSnapshot, row: ConversationItem = item(), quote: import('./artifact-quote').ArtifactQuote | null = null, over: Partial<ViewProps> = {}) =>
  <ThreadClientProvider client={testClient}>{createElement(ConversationView, {
    item: row, snapshot: thread, agents: [nova, iris], bundles: [], loading: false, sending: false,
    draft: '', files: [], error: null, quote, onRemoveQuote: quote ? () => {} : undefined, onDraft: () => {}, onFiles: () => {}, onSend: () => {}, onProfile: () => {},
    onArtifact: () => {}, onShowSidebar: () => {}, sidebarHidden: false, onShowWork: () => {}, inspectorHidden: false,
    onAttachment: () => {}, onResolveApproval: () => {}, approvalBusy: false, onMembers: () => {}, onWorkspaceManager: () => {},
    ...over
  })}</ThreadClientProvider>

const view = (...args: Parameters<typeof viewElement>): string => renderToStaticMarkup(viewElement(...args))

// 占位文案照抄 Mikka：群里写群名（`group-chat-view.tsx:271` 传 group.title，
// `messages/zh-CN.json:5715`「给 {name} 发消息」），只有单聊才写助手名。
describe('composer address names the group, not the lead assistant', () => {
  it('addresses the group by its own title', () => {
    const html = view(snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')]))
    expect(html).toContain('给 发版群 发消息')
    expect(html).toContain('aria-label="给发版群发消息"')
    expect(html).not.toContain('给 Nova 发消息')
  })

  it('keeps the assistant name for a one-to-one conversation', () => {
    const html = view(snapshot('与 Nova 的对话', [member('a1', 'Nova')]), item({ title: '与 Nova 的对话' }))
    expect(html).toContain('给 Nova 发消息')
  })

  it('mentions replace the recipient dropdown: @ names who answers, no @ leaves it to the server', () => {
    const group = view(snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')]))
    expect(group).toContain('aria-label="提及助手"')
    expect(group).not.toContain('ln-composer-hint')
    expect(group).not.toContain('Nova、Iris')
    expect(group).not.toContain('data-testid="composer-model"')
    expect(group).not.toContain('data-testid="composer-thinking"')
    expect(group).not.toContain('ln-permission-chip')
    // 收件人 chip（"{name} 默认" 下拉）已移除。
    expect(group).not.toContain('ln-recipient-control')
    expect(group).not.toContain('默认')
    const direct = view(snapshot('与 Nova 的对话', [member('a1', 'Nova')]), item({ title: '与 Nova 的对话' }))
    expect(direct).not.toContain('ln-composer-hint')
    expect(direct).not.toContain('ln-recipient-control')
    expect(direct).not.toContain('aria-label="提及助手"')
  })

  it('shows the group as a composite title disc and lead creature badge', () => {
    const group = view(snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')]))
    expect(group).toContain('ln-group-avatar is-composite')
    expect(group).toContain('ln-group-composite-disc')
    expect(group).toContain('data-agent="a1"')
  })
})

describe('chat empty, loading and failure states stay distinct', () => {
  it('keeps starters on a truly empty idle thread and swaps them for loading skeletons while loading', () => {
    const thread = snapshot('与 Nova 的对话', [member('a1', 'Nova')])
    const idle = view(thread)
    expect(idle).toContain('ln-empty-starters')
    expect(idle).not.toContain('ln-chat-loading')
    const loadingHtml = renderToStaticMarkup(createElement(ConversationView, {
      item: item(), snapshot: thread, agents: [nova, iris], bundles: [], loading: true, sending: false,
      draft: '', files: [], error: null, onDraft: () => {}, onFiles: () => {}, onSend: () => {},
      onProfile: () => {}, onArtifact: () => {}, onShowSidebar: () => {}, sidebarHidden: false,
      onShowWork: () => {}, inspectorHidden: false, onAttachment: () => {}, onResolveApproval: () => {}, approvalBusy: false
    }))
    expect(loadingHtml).toContain('ln-chat-loading')
    expect(loadingHtml).not.toContain('ln-empty-starters')
  })

  it('a failed run keeps the actionable failure card and never shows starter empty cards', () => {
    const failedRun = {
      id: 'run-failed-empty', threadTurnId: null, conversationId: 'th-1', agentId: 'a1', taskId: null,
      responsibilityKey: 'k', responsibilityGeneration: 0, purpose: '', completionRole: 'required',
      status: 'failed', waitReason: null, cancelRequestedAt: null, cancelReasonCode: null, cancelAcknowledgedAt: null,
      terminalResolutionSource: null, terminalReasonCode: null, failure: null, runtimeModel: null,
      executionEpoch: 0, permissionSemantics: 'core_enforced_v1', invocationKind: 'direct',
      triggerDeliveryGeneration: 0, a2aParentAgentRunId: null, a2aRootAgentRunId: null, a2aDepth: 0,
      executionEvidenceCount: 0, executionEvidenceChangeSequence: 0, hasUnsettledExternalEffects: false,
      workspace: null, startingGitObservation: null, endingGitObservation: null, version: 1,
      createdAt: '2026-11-27T10:00:00.000Z', startedAt: '2026-11-27T10:00:00.000Z',
      endedAt: '2026-11-27T10:01:00.000Z', updatedAt: '2026-11-27T10:01:00.000Z', anchorMessageId: null
    } as unknown as ThreadSnapshot['agentRuns'][number]
    const thread = { ...snapshot('与 Nova 的对话', [member('a1', 'Nova')]), agentRuns: [failedRun] } as ThreadSnapshot
    const html = view(thread)
    expect(html).toContain('ln-run-failure')
    expect(html).not.toContain('ln-empty-starters')
    expect(html).not.toContain('从一条消息开始。')
    expect(html).not.toContain('ln-chat-loading')
  })
})

// 验收 C2：timeline 的群成员事件投影成聊天流系统行（不写库、不进「会话记录」），
// 按 eventId 去重、eventId 空用 globalSequence 兜底，与消息按 createdAt 并入同一条流。
const memberEvent = (eventId: string, agentId: string, eventType: 'camp.member_added' | 'camp.member_removed' | 'thread.member_added' | 'thread.member_removed'): DomainEventView =>
  ({
    globalSequence: 1, eventId, eventType, threadId: 'th-1', entityType: null, entityId: null,
    actorType: null, actorId: null, sourceAgentRunId: null, executionEpoch: null,
    payload: { agentId }, createdAt: '2026-02-03T10:00:00.000Z'
  } as DomainEventView)

describe('member timeline system lines', () => {
  const occurrences = (html: string, marker: string): number => html.split(marker).length - 1

  it('timeline shows a system line when an existing agent is added', () => {
    const thread = {
      ...snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')]),
      timeline: [memberEvent('evt-add-1', 'a2', 'camp.member_added')]
    }
    for (const html of [view(thread), view(thread)]) {
      expect(occurrences(html, 'data-member-event-kind="added"')).toBe(1)
      expect(occurrences(html, 'Iris已加入群聊')).toBe(1)
      expect(html).toContain('data-event-id="evt-add-1"')
    }
  })

  it('timeline shows a system line when an existing agent is removed', () => {
    const thread = {
      ...snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')]),
      timeline: [memberEvent('evt-add-1', 'a2', 'camp.member_added'), memberEvent('evt-remove-1', 'a2', 'camp.member_removed')]
    }
    const html = view(thread)
    expect(html.split('data-member-event-kind="added"').length - 1).toBe(1)
    expect(html.split('Iris已加入群聊').length - 1).toBe(1)
    expect(html.split('data-member-event-kind="removed"').length - 1).toBe(1)
    expect(html.split('Iris已移出群聊').length - 1).toBe(1)
  })
})

// 聊天 | 成果（Mikka ThreadSegments）：线程产出过成果才出现切换；默认停在聊天段，
// 成果分组与打开入口在 ThreadResults/thread-artifacts 的测试里覆盖。
const artifact = (over: Partial<LoomArtifact>): LoomArtifact => ({
  artifactId: 'a1', planId: 'p1', taskId: 't1', agentRunId: 'r1',
  relativePath: 'out/report.md', sha256: 's', sizeBytes: 2048, contentType: null,
  creatorId: 'host', createdAt: '2026-11-26T10:00:00.000Z', ...over
})

const bundleWith = (threadId: string | null, artifacts: LoomArtifact[]): WorkBundle => ({
  mission: { missionId: 'm1', title: '发版', threadId } as unknown as MissionRecord,
  plan: null, tasks: [], candidates: [] as LoomCandidate[], artifacts, reviews: [], verifications: []
})

const viewWithBundles = (thread: ThreadSnapshot, bundles: WorkBundle[]): string =>
  renderToStaticMarkup(createElement(ConversationView, {
    item: item(), snapshot: thread, agents: [nova, iris], bundles, loading: false, sending: false,
    draft: '', files: [], error: null, onDraft: () => {}, onFiles: () => {}, onSend: () => {}, onProfile: () => {},
    onArtifact: () => {}, onShowSidebar: () => {}, sidebarHidden: false, onShowWork: () => {}, inspectorHidden: false,
    onAttachment: () => {}, onResolveApproval: () => {}, approvalBusy: false, onMembers: () => {}, onWorkspaceManager: () => {}
  }))

describe('聊天 | 成果 segmented toggle', () => {
  const thread = snapshot('发版群', [member('a1', 'Nova'), member('a2', 'Iris')])

  it('shows the 聊天/成果 toggle only when this thread produced artifacts', () => {
    const withResults = viewWithBundles(thread, [bundleWith('th-1', [artifact({})])])
    expect(withResults).toContain('ln-thread-tabs')
    expect(withResults).toContain('>聊天</button>')
    expect(withResults).toContain('>成果</button>')
    expect(withResults).toContain('aria-selected="true"') // 默认停在聊天段
    const withoutResults = viewWithBundles(thread, [bundleWith('th-2', [artifact({})])])
    expect(withoutResults).not.toContain('ln-thread-tabs')
  })

  it('keeps the chat transcript as the default segment', () => {
    const html = viewWithBundles(thread, [bundleWith('th-1', [artifact({})])])
    expect(html).toContain('ln-transcript')
    expect(html).toContain('ln-composer')
    // 成果段本体此刻未展开（默认聊天段），切换后的分组渲染在 ThreadResults 测试覆盖。
    expect(html).not.toContain('ln-result-group')
  })
})


describe('collapsible long messages', () => {
  it('wraps normal messages for measured folding without showing a button before measurement', () => {
    const message = (id: string, authorType: 'user' | 'agent', body: string) => ({
      id, sequence: 1, authorType, authorId: authorType === 'user' ? 'local_user' : 'a1', authorDisplayName: null,
      body, withdrawn: false, attachments: [], agentRunId: null, createdAt: '2026-02-03T10:00:00.000Z'
    })
    const thread = {
      ...snapshot('发版群', [member('a1', 'Nova')]),
      messages: [
        message('m-long', 'user', '很长的普通消息'),
        message('m-record', 'agent', '[LOOM_HANDOFF] {"dispatchId":"d1"}')
      ]
    }
    const html = view(thread as unknown as ThreadSnapshot)
    expect(html).toContain('class="ln-collapsible-message"')
    expect(html).toContain('ln-collapsible-frame')
    expect(html).not.toContain('显示更多')
    expect(html).toContain('ln-execution-record')
    expect(html.indexOf('m-long')).toBeGreaterThan(-1)
  })
})


describe('artifact quotes in chat', () => {
  const message = (id: string, authorType: 'user' | 'agent', body: string) => ({
    id, sequence: 1, authorType, authorId: authorType === 'user' ? 'local_user' : 'a1', authorDisplayName: null,
    body, withdrawn: false, attachments: [], agentRunId: null, createdAt: '2026-02-03T10:00:00.000Z'
  })

  it('draws a stored artifact quote above the message instead of raw quote markup', () => {
    const thread = {
      ...snapshot('发版群', [member('a1', 'Nova')]),
      messages: [message('m-quote', 'user', '<quote artifact="art-1" version="2" kind="text">核对首页截图</quote>\n请继续改这一处')]
    }
    const html = view(thread as unknown as ThreadSnapshot)
    expect(html).toContain('data-slot="artifact-quote"')
    expect(html).toContain('核对首页截图')
    expect(html).toContain('请继续改这一处')
    expect(html).not.toContain('&lt;quote')
    expect(html).not.toContain('artifact=&quot;art-1')
  })

  it('removes the pending artifact quote through the chip action', () => {
    const onRemove = vi.fn()
    const [remove] = buttons(ArtifactQuoteChip({
      quote: { artifactId: 'art-1', version: 2, kind: 'text', text: '核对首页截图' }, onRemove
    }))
    expect(remove?.props['aria-label']).toBe('移除成果引用')
    remove?.props.onClick?.()
    expect(onRemove).toHaveBeenCalledOnce()
  })

  it('shows the pending artifact quote as a removable composer chip', () => {
    const html = view(snapshot('发版群', [member('a1', 'Nova')]) as unknown as ThreadSnapshot, item(), { artifactId: 'art-1', version: 2, kind: 'text', text: '核对首页截图' })
    expect(html).toContain('data-slot="artifact-quote-chip"')
    expect(html).toContain('成果 v2')
    expect(html).toContain('移除成果引用')
  })
})

describe('approval cards above composer', () => {
  it('shows per-card waiting age without inventing an expired state', () => {
    const approval = {
      id: 'ap1', actionId: 'ac1', actionKind: 'shell.command', actionSummary: '运行 npm test', canonicalInput: {},
      reason: '这条命令会写入工作目录', agentRunId: 'r1', agentId: 'a1', adapterKind: 'pi',
      nativeMethod: null, requestDigest: null, permissionSemantics: 'core_enforced_v1',
      options: [{ optionId: 'o1', kind: 'allow_once', label: '允许一次', consequence: '只运行这一条命令', nativeResponseDigest: 'd1' }],
      status: 'pending', requestedForUserId: 'local_user', resolvedByType: null, resolvedById: null,
      resolutionCode: null, version: 1, requestedAt: '2026-11-22T00:00:00.000Z', resolvedAt: null
    } as ActionApprovalView
    const thread = { ...snapshot('发版群', [member('a1', 'Nova')]), approvals: [approval] }
    const html = view(thread)
    expect(html).toContain('ln-approval-age')
    expect(html).toContain('已等待')
    expect(html).toContain('等待较久')
    expect(html).not.toContain('已过期')
    expect(html.indexOf('ln-approval-request')).toBeLessThan(html.indexOf('class="ln-composer"'))
  })
})

describe('pending approval option actions', () => {
  const pending: ActionApprovalView = {
    id: 'ap1', actionId: 'ac1', actionKind: 'shell.command', actionSummary: '运行 npm test', canonicalInput: {},
    reason: '这条命令会写入工作目录', agentRunId: 'r1', agentId: 'a1', adapterKind: 'pi',
    nativeMethod: null, requestDigest: null, permissionSemantics: 'core_enforced_v1',
    options: [
      { optionId: 'o1', kind: 'allow_once', label: '允许一次', consequence: '只运行这一条命令', nativeResponseDigest: 'd1' },
      { optionId: 'o2', kind: 'allow_session', label: '本次会话允许', consequence: '本会话不再询问', nativeResponseDigest: 'd2' }
    ],
    status: 'pending', requestedForUserId: 'local_user', resolvedByType: null, resolvedById: null,
    resolutionCode: null, version: 1, requestedAt: '2026-11-22T00:00:00.000Z', resolvedAt: null
  }

  it('carries the exact approval id and Core option from the clicked card button', () => {
    const onResolve = vi.fn()
    const [once, session] = buttons(ApprovalRequestCard({
      approval: pending, agentName: 'Nova', busy: false, onResolve
    }))
    expect(once?.props.children).toBe('允许一次')
    expect(session?.props.children).toBe('本次会话允许')
    session?.props.onClick?.()
    expect(onResolve).toHaveBeenCalledTimes(1)
    expect(onResolve).toHaveBeenCalledWith('ap1', 'o2')
  })

  it('disables every choice while the same request is being submitted', () => {
    const onResolve = vi.fn()
    const choices = buttons(ApprovalRequestCard({
      approval: pending, agentName: 'Nova', busy: true, onResolve
    }))
    expect(choices).toHaveLength(2)
    expect(choices.every(choice => choice.props.disabled === true)).toBe(true)
    expect(onResolve).not.toHaveBeenCalled()
  })
})

// 手机网页（工兵单 C）只认会话流里的两个 DOM 钩子：等待你的授权卡，和消息自带的附件卡。
// 几何与真机截图在 phone-layout.test.tsx 与 host-web-phone-loom.test.mjs 里断言；这里只钉
// 「流程需要的元素确实由 ConversationView 渲染出来」，不合成 Runtime 审批或附件读取。
describe('phone flow hooks: approval and sent attachments', () => {
  const attachment = {
    id: 'at1', displayName: 'release-notes.png', kind: 'file', fileCount: null,
    mediaType: 'image/png', byteSize: 327_680, previewKind: 'image', availability: 'available'
  }
  const sent = {
    id: 'm-attach', sequence: 2, authorType: 'user' as const, authorId: 'local_user', authorDisplayName: null,
    body: '截图在这里', withdrawn: false, attachments: [attachment], agentRunId: null, createdAt: '2026-11-22T00:00:00.000Z'
  }

  it('draws the pending approval as one card above the composer, with an option button per choice', () => {
    const approval = {
      id: 'ap1', actionId: 'ac1', actionKind: 'shell.command', actionSummary: '运行 npm test', canonicalInput: {},
      reason: '这条命令会写入工作目录', agentRunId: 'r1', agentId: 'a1', adapterKind: 'pi',
      nativeMethod: null, requestDigest: null, permissionSemantics: 'core_enforced_v1',
      options: [
        { optionId: 'o1', kind: 'allow_once', label: '允许一次', consequence: '只运行这一条命令', nativeResponseDigest: 'd1' },
        { optionId: 'o2', kind: 'allow_session', label: '本次会话允许', consequence: '本会话不再询问', nativeResponseDigest: 'd2' }
      ],
      status: 'pending', requestedForUserId: 'local_user', resolvedByType: null, resolvedById: null,
      resolutionCode: null, version: 1, requestedAt: '2026-11-22T00:00:00.000Z', resolvedAt: null
    } as ActionApprovalView
    const html = view({ ...snapshot('发版群', [member('a1', 'Nova')]), approvals: [approval] } as unknown as ThreadSnapshot)
    expect(html.match(/class="ln-approval-request"/g)).toHaveLength(1)
    expect(html).toContain('data-state="pending"')
    expect(html).toContain('>允许一次</button>')
    expect(html).toContain('>本次会话允许</button>')
    expect(html).toContain('aria-label="等待你的授权"')
  })

  it('renders a sent attachment inside its message row so the phone file card can size it', () => {
    const html = view({ ...snapshot('发版群', [member('a1', 'Nova')]), messages: [sent] } as unknown as ThreadSnapshot)
    expect(html).toContain('class="ln-message-files"')
    expect(html).toContain('class="ln-file-card is-image"')
    expect(html).toContain('release-notes.png')
    expect(html).toContain('aria-label="预览附件 release-notes.png"')
  })
})

// 思考气泡：正文是 Core 遮蔽后的原文，Renderer 一个字符都不解释；摘要按钮默认 aria-expanded=false，
// 正文以 hidden 收在折叠体内。
// 位置：思考属于**助手消息**——回复落地就长在那条 article 里（作者行之后、正文之前）；回复还没落地
// （运行中 / 回复缺失或被撤回）才用同款助手气泡壳占位。任何位置都不裸放成状态行，也绝不出两份。
// 静态契约用 renderToStaticMarkup 钉住，展开/折叠交互归 ThinkingBubble.test.tsx，这里不写交互测试。
const thinkingRun = (over: Record<string, unknown> = {}) => ({
  id: 'run-1', threadId: 'th-1', agentId: 'a1', status: 'running', version: 1, executionEpoch: 1,
  cancelRequestedAt: null, createdAt: '2026-11-27T10:00:00.000Z', startedAt: '2026-11-27T10:00:00.000Z',
  endedAt: null, anchorMessageId: null, failure: null, ...over
})

const thoughtRow = (over: Record<string, unknown> = {}) => ({
  id: 'ev-thought-1', agentRunId: 'run-1', executionEpoch: 1, sequence: 1, eventType: 'agent.thought.block',
  kind: 'reasoning_summary', phase: 'completed', payload: { itemId: 'item-1', text: '这是一段已遮蔽的思考' },
  contentBlobId: null, contentByteCount: 0, isTruncated: false, occurredAt: '2026-11-27T10:00:00.000Z', ...over
})

// 助手回复：「谁产出的」认 sourceAgentRunId（Core 的 anchorMessageId 是用户输入消息，不是这条回复）。
const reply = (over: Record<string, unknown> = {}) => ({
  id: 'm-agent-1', sequence: 2, authorType: 'agent', authorId: 'a1', authorDisplayName: null,
  body: '助手回复正文', withdrawn: false, attachments: [], sourceAgentRunId: 'run-1',
  createdAt: '2026-11-27T10:00:30.000Z', ...over
})

describe('thinking bubbles: 助手消息里的思考过程（默认折叠）', () => {
  const occurrences = (html: string, marker: string): number => html.split(marker).length - 1
  const threadWith = (over: {
    members?: ReturnType<typeof member>[]
    agentRuns?: unknown[]
    messages?: unknown[]
    executionEvidence?: unknown[]
  }): ThreadSnapshot => ({
    ...snapshot('与 Nova 的对话', over.members ?? [member('a1', 'Nova')]),
    agentRuns: over.agentRuns ?? [],
    messages: over.messages ?? [],
    executionEvidence: over.executionEvidence ?? []
  } as unknown as ThreadSnapshot)
  // 从一个标记开始截到它所在 article 的结尾：用来断言「某条消息里有没有思考块」。
  const articleMarkup = (html: string, marker: string): string => {
    const at = html.indexOf(marker)
    return at < 0 ? '' : html.slice(at, html.indexOf('</article>', at) + '</article>'.length)
  }
  const shellMarkup = (html: string): string => articleMarkup(html, 'data-slot="thinking-shell"')

  it('回复已落地：收尾后折叠成「已思考」，正文 hidden 进 pre，且在那条助手消息里、正文之前', () => {
    const html = view(threadWith({
      agentRuns: [thinkingRun({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z' })],
      messages: [reply()],
      executionEvidence: [thoughtRow()]
    }))
    // 历史快照一挂载就已收尾：没有可信起点，摘要只写「已思考」，不编造秒数。
    expect(html).toContain('data-slot="thinking-bubble" data-state="done"')
    expect(html).toContain('<span class="ln-thinking-title">已思考</span>')
    expect(html).not.toMatch(/ln-thinking-title">已思考 \d+ 秒/)
    expect(html).toContain('class="ln-message-content ln-message-with-thinking"><div class="ln-thinking-bubble"')
    // 按钮 aria-expanded=false，aria-controls 指向收在 hidden 里的那段正文。
    const toggle = html.match(/<button[^>]*class="ln-thinking-toggle"[^>]*>/)?.[0] ?? ''
    expect(toggle).toContain('aria-expanded="false"')
    const controlled = toggle.match(/aria-controls="([^"]+)"/)?.[1] ?? ''
    expect(controlled).not.toBe('')
    expect(html).toContain(`<div class="ln-thinking-body" id="${controlled}" hidden="" data-open="false"><div class="ln-collapse-inner"><pre>这是一段已遮蔽的思考</pre>`)
    const article = html.indexOf('class="ln-message is-assistant')
    const bubble = html.indexOf('ln-thinking-bubble')
    const body = html.indexOf('助手回复正文')
    expect(article).toBeGreaterThan(-1)
    expect(bubble).toBeGreaterThan(article)
    expect(body).toBeGreaterThan(bubble)
    expect(occurrences(html, 'ln-thinking-bubble')).toBe(1)
    expect(html).not.toContain('thinking-shell')
    // 同一个 run 的回复已承载唯一的思考块，不再另挂成功事件。
    expect(html).not.toContain('ln-run-event-line')
    expect(html).not.toContain('运行完成')
  })

  it('运行中默认折叠，保留状态脉冲与可打开的脱敏正文', () => {
    const html = view(threadWith({ agentRuns: [thinkingRun()], messages: [reply({ body: '' })], executionEvidence: [thoughtRow()] }))
    const toggle = html.match(/<button[^>]*class="ln-thinking-toggle"[^>]*>/)?.[0] ?? ''
    expect(toggle).toContain('aria-expanded="false"')
    const target = toggle.match(/aria-controls="([^"]+)"/)?.[1]
    expect(target).toBeTruthy()
    expect(html).toContain(`<div class="ln-thinking-body" id="${target}" hidden="" data-open="false">`)
    expect(html).toContain('data-state="thinking"')
    expect(html).toContain('ln-thinking-pulse')
    expect(html).toContain('思考中…')
    // 正文保留在折叠体，展开无需重新请求；尚无「已思考」的收尾事实。
    const thinkingPre = html.match(/<pre[^>]*>这是一段已遮蔽的思考<\/pre>/)?.[0] ?? ''
    expect(thinkingPre).not.toBe('')
    expect(thinkingPre).not.toContain('hidden')
    expect(html).not.toContain('已思考')
  })

  it('正文按原样保留代理对：emoji 不被拆成两个 UTF-16 单元', () => {
    const html = view(threadWith({
      agentRuns: [thinkingRun({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z' })],
      messages: [reply()],
      executionEvidence: [thoughtRow({ payload: { itemId: 'item-1', text: '😀思考' } })]
    }))
    expect(html).toMatch(/<div class="ln-thinking-body"[^>]* hidden=""[^>]*><div class="ln-collapse-inner"><pre>😀思考<\/pre>/)
  })

  it('运行中尚无回复：出同款助手气泡壳，位于「正在处理」之前，且不伪造消息操作行', () => {
    const html = view(threadWith({ agentRuns: [thinkingRun()], executionEvidence: [thoughtRow()] }))
    expect(html).toContain('<article class="ln-message is-assistant" data-slot="thinking-shell" data-thinking-run-id="run-1">')
    expect(occurrences(html, 'data-slot="thinking-shell"')).toBe(1)
    expect(occurrences(html, 'ln-thinking-bubble')).toBe(1)
    expect(html.indexOf('data-slot="thinking-shell"')).toBeLessThan(html.indexOf('ln-running-status'))
    expect(shellMarkup(html)).toContain('ln-message-content')
    // 壳不是消息：没有操作行、没有复制按钮、没有时间戳、没有消息 id。
    expect(shellMarkup(html)).not.toContain('ln-message-actions')
    expect(shellMarkup(html)).not.toContain('aria-label="复制消息"')
    expect(shellMarkup(html)).not.toContain('<time')
    expect(shellMarkup(html)).not.toContain('data-message-id')
    expect(html).not.toContain('aria-label="复制消息"')
    expect(html).not.toContain('<time')
  })

  it('壳按消息一致的作者行规则：群聊带该 run 助手的头像/名字，单聊不带', () => {
    const group = view(threadWith({
      members: [member('a1', 'Nova'), member('a2', 'Iris')],
      agentRuns: [thinkingRun()],
      executionEvidence: [thoughtRow()]
    }))
    const groupShell = shellMarkup(group)
    expect(groupShell).toContain('ln-message-author')
    expect(groupShell).toContain('Nova')
    expect(groupShell).toContain('data-agent="a1"')
    const direct = view(threadWith({ agentRuns: [thinkingRun()], executionEvidence: [thoughtRow()] }))
    expect(shellMarkup(direct)).not.toContain('ln-message-author')
  })

  it('终态 run 缺回复消息：run-event 位置出壳（不是裸块），RunEventLine 仍在', () => {
    const html = view(threadWith({
      agentRuns: [thinkingRun({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z' })],
      executionEvidence: [thoughtRow()]
    }))
    expect(occurrences(html, 'data-slot="thinking-shell"')).toBe(1)
    expect(occurrences(html, 'ln-thinking-bubble')).toBe(1)
    expect(html.indexOf('data-slot="thinking-shell"')).toBeLessThan(html.indexOf('ln-run-event-line'))
    expect(html).toContain('ln-run-event-line')
    expect(html).toContain('运行完成')
  })

  it('运行中但回复已出现：壳消失，只在消息里留一份', () => {
    const html = view(threadWith({ agentRuns: [thinkingRun()], messages: [reply()], executionEvidence: [thoughtRow()] }))
    expect(occurrences(html, 'ln-thinking-bubble')).toBe(1)
    expect(html).not.toContain('thinking-shell')
    expect(html.indexOf('ln-thinking-bubble')).toBeLessThan(html.indexOf('助手回复正文'))
    expect(html).toContain('ln-running-status')
  })

  it('anchor 指向用户输入消息时绝不进用户气泡：改为出壳', () => {
    const html = view(threadWith({
      agentRuns: [thinkingRun({ anchorMessageId: 'm-user-1' })],
      messages: [reply({ id: 'm-user-1', authorType: 'user', authorId: 'local_user', sourceAgentRunId: null, body: '用户的问题' })],
      executionEvidence: [thoughtRow()]
    }))
    expect(articleMarkup(html, 'ln-message is-user')).not.toContain('ln-thinking-bubble')
    expect(occurrences(html, 'data-slot="thinking-shell"')).toBe(1)
    expect(html.indexOf('ln-thinking-bubble')).toBeGreaterThan(html.indexOf('用户的问题'))
  })

  it('anchor 指向别的 run 的回复时不进那条气泡：必须出壳（并入的是该 run 自己的回复）', () => {
    const html = view(threadWith({
      agentRuns: [thinkingRun({ anchorMessageId: 'm-agent-1', status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z' })],
      messages: [reply({ sourceAgentRunId: 'run-9' })],
      executionEvidence: [thoughtRow()]
    }))
    // 跨 run 的锚点：run-1 的回复还没落地，anchor 却指向 run-9 的消息——不能借别人的气泡。
    expect(articleMarkup(html, 'class="ln-message is-assistant')).not.toContain('ln-thinking-bubble')
    expect(occurrences(html, 'data-slot="thinking-shell"')).toBe(1)
    expect(occurrences(html, 'ln-thinking-bubble')).toBe(1)
    expect(html.indexOf('ln-thinking-bubble')).toBeGreaterThan(html.indexOf('助手回复正文'))
  })

  it('历史助手触发消息缺少归属：各 run 单独出壳，不借该消息气泡', () => {
    const html = view(threadWith({
      agentRuns: [
        thinkingRun({ id: 'run-2', anchorMessageId: 'm-agent-1', startedAt: '2026-11-27T10:00:10.000Z', status: 'succeeded', endedAt: '2026-11-27T10:02:00.000Z' }),
        thinkingRun({ id: 'run-1', anchorMessageId: 'm-agent-1', status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z' })
      ],
      messages: [reply({ id: 'm-agent-1', sourceAgentRunId: null })],
      executionEvidence: [
        thoughtRow({ id: 'ev-2', agentRunId: 'run-2', payload: { itemId: 'b', text: '后一个 run 的思考' } }),
        thoughtRow({ id: 'ev-1', agentRunId: 'run-1', payload: { itemId: 'a', text: '前一个 run 的思考' } })
      ]
    }))
    expect(occurrences(html, 'ln-thinking-bubble')).toBe(2)
    expect(occurrences(html, 'data-slot="thinking-shell"')).toBe(2)
    const legacyArticle = articleMarkup(html, 'data-message-id="m-agent-1"')
    expect(legacyArticle).toContain('助手回复正文')
    expect(legacyArticle).not.toContain('ln-thinking-bubble')
    expect(articleMarkup(html, 'data-thinking-run-id="run-1"')).toContain('前一个 run 的思考')
    expect(articleMarkup(html, 'data-thinking-run-id="run-2"')).toContain('后一个 run 的思考')
    expect(html.indexOf('前一个 run 的思考')).toBeLessThan(html.indexOf('后一个 run 的思考'))
  })

  it('没有思考块就既不出气泡也不出壳', () => {
    expect(view(threadWith({}))).not.toContain('ln-thinking-bubble')
    const html = view(threadWith({ agentRuns: [thinkingRun()], messages: [reply()] }))
    expect(html).not.toContain('ln-thinking-bubble')
    expect(html).not.toContain('thinking-shell')
  })

  it('重复快照数据不重复渲染：同 id 同 sequence 只出一个气泡', () => {
    const html = view(threadWith({ agentRuns: [thinkingRun()], messages: [reply()], executionEvidence: [thoughtRow(), thoughtRow()] }))
    expect(occurrences(html, 'ln-thinking-bubble')).toBe(1)
    expect(occurrences(html, 'data-slot="thinking-shell"')).toBe(0)
  })

  it('同一稳定 id 只留 sequence 更大的那一行（重复行的防御性去重，不是来源优先级）', () => {
    const html = view(threadWith({
      agentRuns: [thinkingRun()],
      messages: [reply()],
      executionEvidence: [
        thoughtRow({ sequence: 2, payload: { itemId: 'item-1', text: '先到的一版' } }),
        thoughtRow({ sequence: 8, payload: { itemId: 'item-1', text: '更完整的一版' } })
      ]
    }))
    expect(occurrences(html, 'ln-thinking-bubble')).toBe(1)
    expect(html).toContain('更完整的一版')
    expect(html).not.toContain('先到的一版')
  })

  it('payload 不是 { itemId, text }（如 PiBot 的 blockId 原生形状）就不渲染，不猜正文', () => {
    const html = view(threadWith({
      agentRuns: [thinkingRun()],
      messages: [reply()],
      executionEvidence: [
        thoughtRow({ payload: { blockId: 'reasoning', text: 'HIDDEN_REASONING' } }),
        thoughtRow({ sequence: 2, eventType: 'agent.text.delta' })
      ]
    }))
    expect(html).not.toContain('ln-thinking-bubble')
    expect(html).not.toContain('HIDDEN_REASONING')
  })

  it('跨执行轮次的同名 itemId 合并为同一折叠块且保留两轮正文（epoch 不丢内容）', () => {
    const html = view(threadWith({
      agentRuns: [thinkingRun()],
      messages: [reply()],
      executionEvidence: [
        thoughtRow({ sequence: 1, executionEpoch: 1, payload: { itemId: 'item-1', text: '第一轮思考' } }),
        thoughtRow({ sequence: 2, executionEpoch: 2, payload: { itemId: 'item-1', text: '第二轮思考' } })
      ]
    }))
    expect(occurrences(html, 'ln-thinking-bubble')).toBe(1)
    expect(html).toContain('第一轮思考')
    expect(html).toContain('第二轮思考')
  })

  it('isTruncated 的行在折叠体内正文之后多一行只读小字，且不给「查看完整内容」出口', () => {
    const html = view(threadWith({
      agentRuns: [thinkingRun()],
      messages: [reply()],
      executionEvidence: [thoughtRow({ isTruncated: true })]
    }))
    const bubbleStart = html.indexOf('class="ln-thinking-bubble"')
    expect(bubbleStart).toBeGreaterThan(-1)
    const bubble = html.slice(bubbleStart, html.indexOf('</div>', bubbleStart) + '</div>'.length)
    expect(bubble).toContain('<p class="ln-thinking-truncated">内容已按上限截断</p>')
    expect(bubble.indexOf('</pre>')).toBeLessThan(bubble.indexOf('内容已按上限截断'))
    // 只报事实：通知本身不是按钮、不是链接，全文也没有「查看完整内容」类承诺。
    const notice = bubble.slice(bubble.indexOf('内容已按上限截断'))
    expect(notice).not.toContain('<button')
    expect(notice).not.toContain('<a ')
    expect(html).not.toContain('查看完整内容')
  })

  it('未截断就不出那行小字', () => {
    const html = view(threadWith({ agentRuns: [thinkingRun()], messages: [reply()], executionEvidence: [thoughtRow()] }))
    expect(html).not.toContain('内容已按上限截断')
    expect(html).not.toContain('查看完整内容')
  })

  it('正文按纯文本转义：标签不会变成元素，也不走 markdown', () => {
    const html = view(threadWith({
      agentRuns: [thinkingRun()],
      messages: [reply()],
      executionEvidence: [thoughtRow({ payload: { itemId: 'item-1', text: '<b>*不是加粗*</b>' } })]
    }))
    // 正文整块只许是 pre 里的一段转义文本（页头还有正常的 <strong>，所以只看 pre 这一块）。
    expect(html).toMatch(/<pre[^>]*>&lt;b&gt;\*不是加粗\*&lt;\/b&gt;<\/pre>/)
  })

  it('每个 run 只拿到自己的思考块', () => {
    const html = view(threadWith({
      agentRuns: [
        thinkingRun({ id: 'run-1' }),
        thinkingRun({ id: 'run-2', status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z' })
      ],
      messages: [reply({ sourceAgentRunId: 'run-2' })],
      executionEvidence: [thoughtRow({ agentRunId: 'run-2', payload: { itemId: 'x', text: '第二个 run 的思考' } })]
    }))
    expect(occurrences(html, 'ln-thinking-bubble')).toBe(1)
    expect(html).toContain('第二个 run 的思考')
    // run-1 没有思考块，不应出壳。
    expect(html).not.toContain('thinking-shell')
  })
})

// 运行中的可选 `liveThinking`：Core 已遮蔽的**整段**正文（不是 delta 原文）按同一个稳定 key 并回来。
// 投影与合并口径由 `thinkingEntryKey` 钉死：同一块永远只有一个气泡，收尾后以封口行为准。
const optionalThread = (over: {
  agentRuns?: unknown[]
  messages?: unknown[]
  executionEvidence?: unknown[]
  liveThinking?: unknown[]
  subagentActivity?: unknown[]
}): ThreadSnapshot => ({
  ...snapshot('与 Nova 的对话', [member('a1', 'Nova')]),
  agentRuns: over.agentRuns ?? [],
  messages: over.messages ?? [],
  executionEvidence: over.executionEvidence ?? [],
  ...(over.liveThinking ? { liveThinking: over.liveThinking } : {}),
  ...(over.subagentActivity ? { subagentActivity: over.subagentActivity } : {})
} as unknown as ThreadSnapshot)

const liveUpdate = (over: Record<string, unknown> = {}) => ({
  agentRunId: 'run-1', executionEpoch: 1, itemId: 'item-1',
  text: '这是一段已遮蔽的思考，还在继续写', updatedAt: '2026-11-27T10:00:02.000Z', ...over
})

describe('live thinking: 运行中的整段正文按稳定 key 并回思考块', () => {
  const bubbles = (html: string): number => html.split('ln-thinking-bubble').length - 1

  it('同一稳定 key 只替换正文，绝不多出第二个气泡', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun()], messages: [reply()], executionEvidence: [thoughtRow()],
      liveThinking: [liveUpdate()]
    }))
    expect(bubbles(html)).toBe(1)
    expect(html).toContain('这是一段已遮蔽的思考，还在继续写')
    expect(html).not.toContain('>这是一段已遮蔽的思考</pre>')
  })

  it('还没有封口行的新 block 接在这个 run 的末尾（合并为单个折叠块且跨执行轮次不串）', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun()], messages: [reply()], executionEvidence: [thoughtRow()],
      liveThinking: [liveUpdate({ itemId: 'item-2', text: '第二块还在写' })]
    }))
    expect(bubbles(html)).toBe(1)
    expect(html.indexOf('这是一段已遮蔽的思考')).toBeLessThan(html.indexOf('第二块还在写'))
    const toggles = html.match(/<button[^>]*class="ln-thinking-toggle"[^>]*>/g) ?? []
    expect(toggles).toHaveLength(1)
    const id = toggles[0]?.match(/aria-controls="([^"]+)"/)?.[1]
    expect(toggles[0]).toContain('aria-expanded="false"')
    expect(id).toBeTruthy()
    expect(html).toContain(`<div class="ln-thinking-body" id="${id}" hidden="" data-open="false">`)
  })

  it('更短的一段绝不盖掉已有正文（运行期快照不乱改历史）', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun()], messages: [reply()],
      executionEvidence: [thoughtRow({ payload: { itemId: 'item-1', text: '已经很长的一段正文' } })],
      liveThinking: [liveUpdate({ text: '短' })]
    }))
    expect(html).toContain('已经很长的一段正文')
    expect(html).not.toContain('>短</pre>')
  })

  it('已收尾的 run 一律以 Core 封口行为准（运行期正文不再生效）', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z' })],
      messages: [reply()], executionEvidence: [thoughtRow()], liveThinking: [liveUpdate()]
    }))
    expect(html).toContain('这是一段已遮蔽的思考')
    expect(html).not.toContain('还在继续写')
  })

  it('形状不对的行整行跳过：不猜正文、不猜 key', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun()], messages: [reply()], executionEvidence: [thoughtRow()],
      liveThinking: [
        { agentRunId: 'run-1', executionEpoch: 1, itemId: 'item-1', text: '   ', updatedAt: '' },
        { agentRunId: '', executionEpoch: 1, itemId: 'item-1', text: '无主正文', updatedAt: '' },
        { agentRunId: 'run-1', executionEpoch: 'x', itemId: 'item-1', text: 'epoch 不对', updatedAt: '' },
        { agentRunId: 'run-1', executionEpoch: 1, text: '没有 itemId', updatedAt: '' }
      ]
    }))
    expect(html).toContain('这是一段已遮蔽的思考')
    expect(html).not.toContain('无主正文')
    expect(html).not.toContain('epoch 不对')
    expect(html).not.toContain('没有 itemId')
    expect(bubbles(html)).toBe(1)
  })

  it('只并当前执行轮次的更新：旧轮次的整段正文不能盖到新快照上', () => {
    const sealed = thoughtRow({ executionEpoch: 2, payload: { itemId: 'item-1', text: '当前轮次的封口正文' } })
    const stale = view(optionalThread({
      agentRuns: [thinkingRun({ executionEpoch: 2 })], messages: [reply()], executionEvidence: [sealed],
      liveThinking: [liveUpdate({ executionEpoch: 1, text: '旧轮次的更长的正文，不应该出现' })]
    }))
    expect(stale).toContain('当前轮次的封口正文')
    expect(stale).not.toContain('旧轮次的更长的正文')
    expect(bubbles(stale)).toBe(1)

    const current = view(optionalThread({
      agentRuns: [thinkingRun({ executionEpoch: 2 })], messages: [reply()], executionEvidence: [sealed],
      liveThinking: [liveUpdate({ executionEpoch: 2, text: '当前轮次的整段更新，比封口更长' })]
    }))
    expect(current).toContain('当前轮次的整段更新，比封口更长')
    expect(bubbles(current)).toBe(1)
  })
})

// 子代理审计行：仓库里没有 `loom.subagent.running|completed|cancelled` 事件——started 之后、
// terminal 之前就是运行中，completed/cancelled/failed 都是 terminal 的 status。这里把可选投影行
// 折成**一行**紧凑活动行；父 run 不在跑就不出脉冲，不把结束的子代理画成永动机。
const subagentRow = (over: Record<string, unknown> = {}) => ({
  key: 'call-1', parentAgentRunId: 'run-1', executionEpoch: 1, status: 'started',
  startedAt: '2026-11-27T10:00:05.000Z', updatedAt: '2026-11-27T10:00:05.000Z', ...over
})

describe('subagent activity: 审计行 → 一行紧凑聊天活动行', () => {
  const subagentMarkup = (html: string): string => {
    const at = html.indexOf('class="ln-member-system-line ln-subagent-line"')
    return at < 0 ? '' : html.slice(at, html.indexOf('</p>', at) + '</p>'.length)
  }
  // 按 data-subagent-key 截到它所在那一行：跨轮次时同页会有多行，不能只看第一行。
  const rowMarkup = (html: string, key: string): string => {
    const at = html.indexOf(`data-subagent-key="${key}"`)
    if (at < 0) return ''
    const start = html.lastIndexOf('<p ', at)
    return html.slice(start, html.indexOf('</p>', at) + '</p>'.length)
  }

  it('started + usage + terminal 折成一行：状态取终态，耗时/用量/摘要一起报', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z' })],
      messages: [reply()], executionEvidence: [thoughtRow()],
      subagentActivity: [
        subagentRow(),
        subagentRow({ status: 'usage', updatedAt: '2026-11-27T10:00:09.000Z', usage: { inputTokens: 1200, outputTokens: 340, turns: 2 } }),
        subagentRow({ status: 'completed', updatedAt: '2026-11-27T10:00:12.000Z', durationMs: 7000, summary: '只读子代理的遮蔽摘要' })
      ]
    }))
    expect(html.split('ln-subagent-line').length - 1).toBe(1)
    const markup = subagentMarkup(html)
    // 分组口径包含父 run 与执行轮次：同名 child call 跨轮次不会被并成一行。
    expect(markup).toContain('data-subagent-key="subagent:run-1:1:call-1"')
    expect(markup).toContain('data-subagent-status="completed"')
    expect(markup).toContain('子代理已完成')
    expect(markup).toContain('7 秒')
    expect(markup).toContain('输入 1,200')
    expect(markup).toContain('2 轮')
    expect(markup).toContain('只读子代理的遮蔽摘要')
    // 终态行不出脉冲。
    expect(markup).not.toContain('ln-subagent-pulse')
    expect(markup).not.toContain('data-subagent-live')
  })

  it('父 run 还在跑且没有终态行：一行运行中 + 脉冲', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun()], messages: [reply()], executionEvidence: [thoughtRow()],
      subagentActivity: [subagentRow({ status: 'usage', usage: { inputTokens: 10 } })]
    }))
    const markup = subagentMarkup(html)
    expect(markup).toContain('data-subagent-status="usage"')
    expect(markup).toContain('子代理运行中')
    expect(markup).toContain('ln-subagent-pulse')
    expect(markup).toContain('data-subagent-live="true"')
  })

  it('父 run 已收尾但没有终态行：不出脉冲，也不是「已完成」', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z' })],
      messages: [reply()], executionEvidence: [thoughtRow()],
      subagentActivity: [subagentRow()]
    }))
    const markup = subagentMarkup(html)
    expect(markup).toContain('子代理已启动')
    expect(markup).not.toContain('子代理已完成')
    expect(markup).not.toContain('ln-subagent-pulse')
  })

  it('rejected / cancelled / 带下划线的真实终态词都能出词，未知状态原样带上不猜语义', () => {
    const cases: Array<[string, string]> = [
      ['rejected', '子代理被拒绝'],
      ['cancelled', '子代理已取消'],
      ['timed_out', '子代理超时'],
      ['budget_exceeded', '子代理超出预算'],
      ['failed', '子代理失败'],
      ['weird_state', '子代理 · weird_state']
    ]
    for (const [status, expected] of cases) {
      const html = view(optionalThread({
        agentRuns: [thinkingRun({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z' })],
        messages: [reply()], executionEvidence: [thoughtRow()],
        subagentActivity: [subagentRow({ status })]
      }))
      expect(subagentMarkup(html)).toContain(expected)
    }
  })

  it('同名 child call 跨执行轮次不合并；归属不到当前 run / 轮次比 run 还新的行跳过', () => {
    const crossEpoch = view(optionalThread({
      agentRuns: [thinkingRun({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z', executionEpoch: 2 })],
      messages: [reply()], executionEvidence: [thoughtRow()],
      subagentActivity: [
        subagentRow({ status: 'completed', executionEpoch: 1 }),
        subagentRow({ status: 'completed', executionEpoch: 2, startedAt: '2026-11-27T10:05:00.000Z', updatedAt: '2026-11-27T10:05:01.000Z' })
      ]
    }))
    // 两轮各一行（key 相同，但 epoch 不同）。
    expect(crossEpoch.split('ln-subagent-line').length - 1).toBe(2)
    expect(crossEpoch).toContain('data-subagent-key="subagent:run-1:1:call-1"')
    expect(crossEpoch).toContain('data-subagent-key="subagent:run-1:2:call-1"')

    // 父 run 不在当前快照里、或轮次比 run 当前轮次还新：两行都不可能存在，一律不画。
    const unattributable = view(optionalThread({
      agentRuns: [thinkingRun({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z', executionEpoch: 1 })],
      messages: [reply()], executionEvidence: [thoughtRow()],
      subagentActivity: [
        subagentRow({ parentAgentRunId: 'run-9' }),
        subagentRow({ executionEpoch: 3 })
      ]
    }))
    expect(unattributable).not.toContain('ln-subagent-line')
  })

  it('旧轮次的 started/usage 行不在更新的轮次里闪脉冲，也不说「运行中」', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun({ executionEpoch: 2 })], messages: [reply()], executionEvidence: [thoughtRow()],
      subagentActivity: [
        subagentRow({ executionEpoch: 1, status: 'started' }),
        subagentRow({ key: 'call-usage-old', executionEpoch: 1, status: 'usage', usage: { inputTokens: 5 } }),
        subagentRow({ key: 'call-usage-current', executionEpoch: 2, status: 'usage', usage: { inputTokens: 5 } })
      ]
    }))
    expect(html.split('ln-subagent-line').length - 1).toBe(3)

    // 旧轮次：一行已启动、一行未完成，都不带脉冲。
    const oldStarted = rowMarkup(html, 'subagent:run-1:1:call-1')
    expect(oldStarted).toContain('子代理已启动')
    expect(oldStarted).not.toContain('ln-subagent-pulse')
    expect(oldStarted).not.toContain('data-subagent-live')
    const oldUsage = rowMarkup(html, 'subagent:run-1:1:call-usage-old')
    expect(oldUsage).toContain('子代理未完成')
    expect(oldUsage).not.toContain('子代理运行中')
    expect(oldUsage).not.toContain('ln-subagent-pulse')

    // 当前轮次才是真的在跑：一行脉冲，且全页只有这一个。
    const currentUsage = rowMarkup(html, 'subagent:run-1:2:call-usage-current')
    expect(currentUsage).toContain('子代理运行中')
    expect(currentUsage).toContain('ln-subagent-pulse')
    expect(currentUsage).toContain('data-subagent-live="true"')
    expect(html.split('ln-subagent-pulse').length - 1).toBe(1)
  })

  it('旧快照没有 subagentActivity：一行都不出现；形状不对的行同样跳过', () => {
    const legacy = view(optionalThread({ agentRuns: [thinkingRun()], messages: [reply()], executionEvidence: [thoughtRow()] }))
    expect(legacy).not.toContain('ln-subagent-line')
    const bad = view(optionalThread({
      agentRuns: [thinkingRun()], messages: [reply()], executionEvidence: [thoughtRow()],
      subagentActivity: [
        { key: '', parentAgentRunId: 'run-1', executionEpoch: 1, status: 'started' },
        { key: 'call-2', parentAgentRunId: '', executionEpoch: 1, status: 'started' },
        { key: 'call-3', parentAgentRunId: 'run-1', status: 'started' },
        { key: 'call-4', parentAgentRunId: 'run-1', executionEpoch: 1, status: 42 },
        'not-an-object'
      ]
    }))
    expect(bad).not.toContain('ln-subagent-line')
  })
})

// 工具行宿主（SSR 侧）：运行中的 run 自动挂载（分页读取在浏览器里发生，静态渲染不出内容）；
// 终态 run 收成一行「工具调用 · 时长」（真按钮 + aria-expanded/aria-controls），
// 展开才去读既有分页 API。没证据计数的旧快照不出任何折叠行。
describe('tool activity host: 不画空的工具折叠行', () => {
  it('终态 run 有证据计数：收成一行（按钮 + 总耗时）且默认收起', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z', executionEvidenceCount: 2 })],
      executionEvidence: []
    }))
    expect(html).toContain('data-slot="run-tools-shell"')
    // 标题行是**真的按钮**：aria-expanded=false，aria-controls 指向正文，正文此刻是隐藏的。
    expect(html).toContain('ln-chat-tools-toggle')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('aria-controls=')
    expect(html).toMatch(/class="ln-chat-tools-body"[^>]*hidden/)
    expect(html).toContain('工具调用 · 1 分 0 秒')
    // 没展开就没有分页读取，也没有工具卡。
    expect(html).not.toContain('data-slot="run-tools"')
    expect(html).not.toContain('tool-activity-group')
  })

  it('旧快照没有证据计数、也没有思考块：不出壳、不出工具折叠行', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z' })],
      executionEvidence: []
    }))
    expect(html).not.toContain('data-slot="run-tools-shell"')
    expect(html).not.toContain('thinking-shell')
  })

  it('终态 run 只有非工具证据：不出「工具调用」折叠行', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun({
        status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z',
        executionEvidenceCount: 2, executionToolCount: 0
      })],
      executionEvidence: []
    }))
    expect(html).not.toContain('data-slot="run-tools-shell"')
    expect(html).not.toContain('工具调用')
    expect(html).not.toContain('thinking-shell')
  })

  it('终态 run 有工具证据：收成一行', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun({
        status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z',
        executionEvidenceCount: 2, executionToolCount: 1
      })],
      executionEvidence: []
    }))
    expect(html).toContain('data-slot="run-tools-shell"')
    expect(html).toContain('工具调用 · 1 分 0 秒')
  })

  it('锚进助手回复的 run 只在消息里挂一次工具宿主（不另出壳）', () => {
    const html = view(optionalThread({
      agentRuns: [thinkingRun({ status: 'succeeded', endedAt: '2026-11-27T10:01:00.000Z', executionEvidenceCount: 2 })],
      messages: [reply()], executionEvidence: [thoughtRow()]
    }))
    expect(html.split('data-slot="run-tools-shell"').length - 1).toBe(1)
    expect(html.indexOf('data-slot="run-tools-shell"')).toBeGreaterThan(html.indexOf('data-message-id="m-agent-1"'))
    expect(html).not.toContain('thinking-shell')
  })
})

describe('optimistic sending and queued steer supplements', () => {
  const queuedRun = (over: Record<string, unknown> = {}) => ({
    id: 'run-queued', threadTurnId: null, conversationId: 'th-1', agentId: 'a1', taskId: null,
    responsibilityKey: 'k', responsibilityGeneration: 0, purpose: '', completionRole: 'required',
    status: 'queued', waitReason: null, cancelRequestedAt: null, cancelReasonCode: null, cancelAcknowledgedAt: null,
    terminalResolutionSource: null, terminalReasonCode: null, failure: null, runtimeModel: null,
    executionEpoch: 0, permissionSemantics: 'core_enforced_v1', invocationKind: 'direct',
    triggerDeliveryGeneration: 0, a2aParentAgentRunId: null, a2aRootAgentRunId: null, a2aDepth: 0,
    executionEvidenceCount: 0, executionEvidenceChangeSequence: 0, hasUnsettledExternalEffects: false,
    workspace: null, startingGitObservation: null, endingGitObservation: null, version: 1,
    createdAt: '2026-12-27T00:00:00.000Z', startedAt: null, endedAt: null, canSteer: true, ...over
  })

  it('offers steer for a queued run with Core epoch 0 and withholds it when Core says no', () => {
    const base = snapshot('与 Nova 的对话', [member('a1', 'Nova')])
    const ready = view({ ...base, agentRuns: [queuedRun()] } as unknown as ThreadSnapshot, item({ title: '与 Nova 的对话' }), null, { draft: '补充一句' })
    expect(ready).toContain('aria-label="追加到当前执行"')
    const withheld = view({ ...base, agentRuns: [queuedRun({ canSteer: false })] } as unknown as ThreadSnapshot, item({ title: '与 Nova 的对话' }), null, { draft: '补充一句' })
    expect(withheld).toContain('aria-label="发送消息"')
  })

  it('shows the optimistic user bubble immediately before any echo arrives', () => {
    const base = snapshot('与 Nova 的对话', [member('a1', 'Nova')])
    const outgoing: OutgoingSend[] = [{ localId: 'out-1', originKey: 'th-1', itemId: 'th-1', threadId: 'th-1', agentId: 'a1', draft: { text: '第二条', files: [] }, consume: true, status: 'sending', threadMessageId: null, baselineIds: [], createdAt: '2026-12-27T00:00:00.000Z' }]
    const html = view(base, item({ title: '与 Nova 的对话' }), null, { outgoing, draft: '' })
    expect(html.match(/data-optimistic="out-1"/g)).toHaveLength(1)
    expect(html).toContain('第二条')
    expect(html).not.toContain('待确认')
  })

  it('keeps the server echo row and shows the unmatched local row as pending instead of duplicating its body', () => {
    const base = snapshot('与 Nova 的对话', [member('a1', 'Nova')])
    const echo = { id: 'm-echo', sequence: 1, timelineGlobalSequence: null, authorType: 'user', authorId: 'local_user', authorDisplayName: null, sourceAgentRunId: null, body: '第二条', content: { version: 2, segments: [] }, attachments: [], addressMode: 'default', addressedAgentIds: [], replyToThreadMessageId: null, threadTurnId: null, presentation: null, createdAt: '2026-12-27T00:00:00.000Z', withdrawn: false, canWithdraw: false, version: 1 }
    const outgoing: OutgoingSend[] = [{ localId: 'out-1', originKey: 'th-1', itemId: 'th-1', threadId: 'th-1', agentId: 'a1', draft: { text: '第二条', files: [] }, consume: true, status: 'sending', threadMessageId: null, baselineIds: [], createdAt: '2026-12-27T00:00:00.000Z' }]
    const html = view({ ...base, messages: [echo] } as unknown as ThreadSnapshot, item({ title: '与 Nova 的对话' }), null, { outgoing, pendingConfirmationIds: ['out-1'], draft: '' })
    expect(html).toContain('data-message-id="m-echo"')
    expect(html).toContain('data-optimistic="out-1"')
    expect(html).toContain('data-state="confirming"')
    expect(html).toContain('待确认')
    expect(html.match(/第二条/g)).toHaveLength(1)
  })

  it('keeps an earlier echo ahead of later optimistic rows even when the echo timestamp is newer', () => {
    const base = snapshot('与 Nova 的对话', [member('a1', 'Nova')])
    const echo = { id: 'm-1', sequence: 1, timelineGlobalSequence: null, authorType: 'user', authorId: 'local_user', authorDisplayName: null, sourceAgentRunId: null, body: '第一条', content: { version: 2, segments: [] }, attachments: [], addressMode: 'default', addressedAgentIds: [], replyToThreadMessageId: null, threadTurnId: null, presentation: null, createdAt: '2026-12-27T00:00:05.000Z', withdrawn: false, canWithdraw: false, version: 1 }
    const outgoing: OutgoingSend[] = [{ localId: 'out-2', originKey: 'th-1', itemId: 'th-1', threadId: 'th-1', agentId: 'a1', draft: { text: '第二条', files: [] }, consume: true, status: 'sending', threadMessageId: null, baselineIds: ['m-1'], createdAt: '2026-12-27T00:00:01.000Z' }]
    const html = view({ ...base, messages: [echo] } as unknown as ThreadSnapshot, item({ title: '与 Nova 的对话' }), null, { outgoing, draft: '' })
    expect(html.indexOf('第一条')).toBeGreaterThanOrEqual(0)
    expect(html.indexOf('第一条')).toBeLessThan(html.indexOf('第二条'))
  })

  it('keeps the send button usable for the next message while an earlier send is in flight', () => {
    const base = snapshot('与 Nova 的对话', [member('a1', 'Nova')])
    const next = view(base, item({ title: '与 Nova 的对话' }), null, { sending: true, draft: '第二条' })
    expect(next).toContain('aria-label="发送消息"')
    expect(next).not.toMatch(/<button class="ln-send-button"[^>]*disabled=""/u)
    const empty = view(base, item({ title: '与 Nova 的对话' }), null, { sending: true, draft: '' })
    expect(empty).toMatch(/<button class="ln-send-button"[^>]*disabled=""/u)
    expect(empty).toContain('aria-label="正在发送"')
  })

  it('shows recoverable failed text beside a later draft and retries the failed original, not the later draft', () => {
    const base = snapshot('与 Nova 的对话', [member('a1', 'Nova')])
    const html = view(base, item({ title: '与 Nova 的对话' }), null, { error: '连接中断', draft: '后续草稿', errorRecovery: { text: '失败原文', files: [] }, onRecoverFailed: () => {}, onRetryFailed: () => {} })
    expect(html).toContain('未发出的原文')
    expect(html).toContain('失败原文')
    expect(html).toContain('找回原文')
    expect(html).toContain('后续草稿')
    expect(html).toContain('重试失败消息')
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>重试失败消息<\/button>/u)
    const blocked = view(base, item({ title: '与 Nova 的对话' }), null, { error: '连接中断', draft: '后续草稿', errorRecovery: { text: '失败原文', files: [] }, onRetryFailed: () => {} })
    expect(blocked).not.toContain('找回原文')
    expect(blocked).toContain('重试失败消息')
  })
})

describe('living conversation and message groups', () => {
  it('opts the welcome avatar into pokes and listening, but never renders voice on the server', () => {
    const base = optionalThread({})
    const idle = view(base)
    expect(idle).not.toContain('composer-voice-button')
    expect(idle).not.toContain('data-face="drowsy"')
    expect(idle).toContain('data-face="idle" data-animated="true" data-pokeable="true"')
    const listening = view(base, item(), null, { draft: '问题' })
    expect(listening).toContain('data-live-state="listening"')
    expect(listening).toContain('data-face="listening" data-animated="true" data-pokeable="true"')
  })

  it('keeps sidecar replies separate, names the group once and places its living portrait at the tail', () => {
    const html = view(optionalThread({ messages: [
      reply({ id: 'quick', sequence: 1, sourceAgentRunId: null }), reply({ id: 'head', sequence: 2 }),
      reply({ id: 'middle', sequence: 3 }), reply({ id: 'end', sequence: 4 })
    ] }))
    const [quick, head, middle, end] = html.match(/<article\b[^>]*data-message-id="[^"]+"[\s\S]*?<\/article>/g) ?? []
    expect(quick).not.toContain('is-group-')
    expect(quick).toContain('class="ln-message-avatar"')
    expect(quick).toContain('data-animated="true"')
    expect(head).toContain('is-group-start')
    expect(head).toContain('ln-message-author')
    expect(head).toContain(`--ln-author-accent:${botAccentColor('a1')}`)
    expect(head).toMatch(/>Nova<\/span><time datetime="[^"]+"/i)
    expect(middle).toContain('is-group-middle')
    for (const part of [head, middle]) {
      expect(part).toContain('ln-message-avatar is-placeholder')
      expect(part).not.toContain('member-avatar')
    }
    expect(end).toContain('is-group-end')
    expect(end).toContain('class="ln-message-avatar"')
    expect(end).toContain('data-animated="true"')
    for (const part of [middle, end]) expect(part).not.toContain('ln-message-author')
  })

  it('matches the built-in primary author accent to the pink ghost', () => {
    const html = view(optionalThread({ messages: [reply()] }), item(), null, {
      agents: [{ ...nova, isBuiltinPiPrimary: true }]
    })
    expect(html).toContain('--ln-author-accent:#ec4899')
  })

  it('matches a saved bot color even when it overrides the primary ghost', () => {
    const avatarRef = botMemberAvatarRef('rocket', '#7a7a7a', '00000000-0000-4000-8000-000000000001')
    const html = view(optionalThread({ messages: [reply()] }), item(), null, {
      agents: [{ ...nova, isBuiltinPiPrimary: true, avatarRef }]
    })
    expect(html).toContain('--ln-author-accent:#7a7a7a')
  })

  it.each(['你好', '新任务：帮我检查文档', '顺便兼容一下手机', '换个方法：先跑测试'])('leaves routing advice to Dual-Brain when enabled: %s', draft => {
    const base = optionalThread({ agentRuns: [thinkingRun({ canSteer: true })] })
    const props = { client: testClient, draft }
    expect(view(base, item(), null, { ...props, dualBrainAutoRoute: false })).toContain('data-slot="midturn-suggestion"')
    const auto = view(base, item(), null, { ...props, dualBrainAutoRoute: true })
    expect(auto).not.toContain('data-slot="midturn-suggestion"')
    expect(auto).not.toContain('data-testid="foreground-open"')
    expect(auto).not.toContain('data-testid="chat-task-capsule"')
    expect(auto.match(/data-testid="run-progress-toggle"/g)).toHaveLength(1)
    expect(auto.match(/class="ln-send-button"/g)).toHaveLength(1)
    expect(auto).toContain('aria-label="发送消息"')
  })
})

describe('mounted conversation controls', () => {
  let cleanup: (() => void) | undefined
  afterEach(() => {
    cleanup?.()
    cleanup = undefined
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  async function mount(initial: Partial<ViewProps> = {}) {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanup = () => { act(() => root.unmount()); host.remove() }
    const base = optionalThread({})
    const onDraft = vi.fn(), onSend = vi.fn()
    let props: Partial<ViewProps> = { onDraft, onSend, ...initial }
    const update = async (next: Partial<ViewProps>) => {
      props = { ...props, ...next }
      await act(async () => { root.render(viewElement(base, item(), null, props)) })
    }
    await update({})
    const input = host.querySelector<HTMLTextAreaElement>('.ln-composer-footer > textarea')!
    const key = (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
      act(() => { input.dispatchEvent(event) })
      return event.defaultPrevented
    }
    return { host, input, key, update, onDraft, onSend }
  }

  it('sleeps only after 90 quiet seconds, wakes on movement or focus and never sleeps over a draft', async () => {
    vi.useFakeTimers()
    const { host, input, update } = await mount()
    const face = () => host.querySelector<HTMLElement>('.ln-identity-pill [data-face]')?.dataset.face
    expect(face()).toBe('idle')
    act(() => { vi.advanceTimersByTime(89_999) })
    expect(face()).toBe('idle')
    act(() => { vi.advanceTimersByTime(1) })
    expect(face()).toBe('drowsy')
    act(() => { window.dispatchEvent(new Event('pointermove')) })
    expect(face()).toBe('idle')
    act(() => { vi.advanceTimersByTime(90_000) })
    expect(face()).toBe('drowsy')
    act(() => input.focus())
    expect(face()).toBe('idle')
    await update({ draft: '正在输入' })
    act(() => { vi.advanceTimersByTime(90_000) })
    expect(face()).toBe('listening')
  })

  it.each([['succeeded', 'finished', 2200], ['failed', 'failed', 5000]] as const)('expires the %s face relative to endedAt, not mount', async (status, state, duration) => {
    vi.useFakeTimers()
    const endedAt = new Date(Date.now() - 500).toISOString()
    const { host } = await mount({ snapshot: optionalThread({ agentRuns: [thinkingRun({ status, endedAt })] }) })
    const face = () => host.querySelector<HTMLElement>('.ln-identity-pill [data-face]')?.dataset.face
    expect(face()).toBe(state)
    act(() => { vi.advanceTimersByTime(duration - 501) })
    expect(face()).toBe(state)
    act(() => { vi.advanceTimersByTime(1) })
    expect(face()).toBe('idle')
  })

  it('keeps the progress prefix while rotating a secondary hint, then uses the actual tool count', async () => {
    vi.useFakeTimers()
    const { host, update } = await mount({ snapshot: optionalThread({ agentRuns: [thinkingRun()] }) })
    const label = () => host.querySelector('.ln-running-status .ln-activity-shimmer')?.textContent
    expect(label()).toBe('Nova正在处理')
    await act(async () => { await vi.advanceTimersByTimeAsync(3200) })
    expect(label()).toBe('Nova正在处理 · 正在理清思路…')
    act(() => { vi.advanceTimersByTime(3200) })
    expect(label()).toContain('正在拆解步骤…')
    await update({ snapshot: optionalThread({ agentRuns: [thinkingRun({ executionToolCount: 3 })] }) })
    expect(label()).toBe('Nova正在处理 · 正在推进第 3 步…')
  })

  it('wraps slash selection, ignores IME, clears only selected words, and never submits the form', async () => {
    const onSlashCommand = vi.fn()
    const { host, input, key, onSend, onDraft, update } = await mount({ draft: '/', onSlashCommand })
    const active = () => host.querySelector('[data-slot="slash-commands"] [aria-selected="true"] strong')?.textContent
    expect(active()).toBe('/new')
    expect(key('ArrowUp')).toBe(true)
    expect(active()).toBe('/clear')
    key('ArrowDown')
    key('ArrowDown')
    expect(active()).toBe('/work')
    expect(document.getElementById(input.getAttribute('aria-activedescendant')!)?.textContent).toContain('/work')
    expect(key('Enter', { isComposing: true })).toBe(false)
    expect(onDraft).not.toHaveBeenCalled()
    expect(key('Enter')).toBe(true)
    expect(onSlashCommand).toHaveBeenCalledWith('work')
    expect(onDraft).toHaveBeenLastCalledWith('')
    await update({ draft: '/ca' })
    expect(key('Tab')).toBe(true)
    expect(onSlashCommand).toHaveBeenLastCalledWith('canvas')
    await update({ draft: '/n' })
    expect(key('Escape')).toBe(true)
    expect(active()).toBeUndefined()
    expect(onDraft).toHaveBeenCalledTimes(2)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('opens the profile drawer from /model without sending a message or invoking the shell router', async () => {
    const onToggleProfileDrawer = vi.fn(), onProfile = vi.fn(), onSlashCommand = vi.fn()
    const { host, key, onSend, onDraft, update } = await mount({ draft: '/model', onToggleProfileDrawer, onProfile, onSlashCommand })
    const option = host.querySelector('[data-slot="slash-commands"] [role="option"]')!
    expect(option.querySelector('strong')?.textContent).toBe('/model')
    expect(option.querySelector('span')?.textContent).toBe('打开角色详情与模型切换')
    expect(key('Enter')).toBe(true)
    expect(onToggleProfileDrawer).toHaveBeenCalledOnce()
    expect(onProfile).not.toHaveBeenCalled()
    expect(onSlashCommand).not.toHaveBeenCalled()
    expect(onDraft).toHaveBeenCalledWith('')
    await update({ draft: '/mo', onToggleProfileDrawer: undefined, onSlashCommand: undefined })
    expect(key('Tab')).toBe(true)
    expect(onProfile).toHaveBeenCalledOnce()
    expect(onSend).not.toHaveBeenCalled()
  })

  it('executes local work, stop, clear and find commands without a shell router', async () => {
    const onShowWork = vi.fn(), onStopRun = vi.fn()
    const run = thinkingRun({ status: 'queued' })
    const { host, update, key, onSend, onDraft } = await mount({
      snapshot: optionalThread({ agentRuns: [run] }), draft: '/wo', onShowWork, onStopRun
    })
    act(() => host.querySelector<HTMLButtonElement>('[data-slot="slash-commands"] button')!.click())
    expect(onShowWork).toHaveBeenCalledOnce()
    await update({ draft: '/st' })
    key('Enter')
    expect(onStopRun).toHaveBeenCalledWith(run)
    await update({ draft: '/clear' })
    key('Tab')
    await update({ draft: '/find' })
    key('Enter')
    expect(host.querySelector('.ln-thread-find-trigger')?.getAttribute('aria-expanded')).toBe('true')
    expect(onDraft.mock.calls).toEqual([[''], [''], [''], ['']])
    expect(onSend).not.toHaveBeenCalled()
  })

  it('quotes 160 Unicode characters with multiline Markdown, preserves the draft, and only re-edits user messages', async () => {
    const text = `首行\n${'😀'.repeat(160)}尾`
    const { host, input, onDraft, onSend } = await mount({ draft: '保留', snapshot: optionalThread({ messages: [
      reply({ body: text }), reply({ id: 'mine', authorType: 'user', authorId: 'local_user', body: '再问一遍', sequence: 3 })
    ] }) })
    expect(host.querySelectorAll('[aria-label="复制消息"]')).toHaveLength(2)
    expect(host.querySelectorAll('[aria-label="重新编辑"]')).toHaveLength(1)
    act(() => host.querySelector<HTMLButtonElement>('.is-assistant [aria-label="引用回复"]')!.click())
    expect(onDraft).toHaveBeenLastCalledWith(`> 首行\n> ${'😀'.repeat(157)}\n\n保留`)
    expect(document.activeElement).toBe(input)
    act(() => host.querySelector<HTMLButtonElement>('.is-user [aria-label="重新编辑"]')!.click())
    expect(onDraft).toHaveBeenLastCalledWith('再问一遍')
    expect(onSend).not.toHaveBeenCalled()
  })

  const touch = (target: Element, type: string, clientX: number, clientY: number) => {
    const point = { clientX, clientY }
    const event = Object.assign(new Event(type, { bubbles: true }), { touches: type === 'touchend' ? [] : [point], changedTouches: [point] })
    act(() => { target.dispatchEvent(event) })
  }

  it('requires a stationary 450ms press, cancels on scroll, and recognizes only a narrow rightward edge swipe', async () => {
    vi.useFakeTimers()
    const onShowSidebar = vi.fn()
    const { host } = await mount({ sidebarHidden: true, onShowSidebar, snapshot: optionalThread({ messages: [reply()] }) })
    const content = host.querySelector('.ln-message-content')!
    for (const [x, dx, dy] of [[25, 90, 0], [12, 67, 0], [12, 80, 42], [24, 68, -41]]) {
      touch(content, 'touchstart', x, 100)
      touch(content, 'touchend', x + dx, 100 + dy)
    }
    expect(onShowSidebar).toHaveBeenCalledOnce()
    touch(content, 'touchstart', 60, 100)
    touch(content, 'touchmove', 60, 120)
    act(() => { vi.advanceTimersByTime(450) })
    expect(document.querySelector('.ln-context-action-menu')).toBeNull()
    touch(content, 'touchstart', 60, 100)
    act(() => { host.querySelector('.ln-transcript')!.dispatchEvent(new Event('scroll')); vi.advanceTimersByTime(450) })
    expect(document.querySelector('.ln-context-action-menu')).toBeNull()
    touch(content, 'touchstart', 60, 100)
    act(() => { vi.advanceTimersByTime(449) })
    expect(document.querySelector('.ln-context-action-menu')).toBeNull()
    await act(async () => { vi.advanceTimersByTime(1) })
    expect(Array.from(document.querySelectorAll('[role="menuitem"]'), button => button.textContent)).toEqual(['复制消息', '引用回复'])
  })

  it('right-click re-edit is a draft action, not a retry submission', async () => {
    const mine = reply({ authorType: 'user', authorId: 'local_user', body: '我的提问', sourceAgentRunId: null })
    const { host, input, onDraft, onSend } = await mount({ snapshot: optionalThread({ messages: [mine] }) })
    const event = new MouseEvent('contextmenu', { clientX: 15, clientY: 50, bubbles: true, cancelable: true })
    await act(async () => { host.querySelector('.ln-message-content')!.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
    expect(buttons.map(button => button.textContent)).toEqual(['复制消息', '引用回复', '填入输入框重发'])
    await act(async () => { buttons[2].click() })
    expect(onDraft).toHaveBeenCalledWith('我的提问')
    expect(document.activeElement).toBe(input)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('does not offer unconfirmed or cloud-only recognition', async () => {
    vi.stubGlobal('SpeechRecognition', class { static available = async () => 'downloadable' })
    const { host } = await mount()
    expect(host.querySelector('[data-testid="composer-voice-button"]')).toBeNull()
  })

  it('dictates finalized segments only into the latest draft and releases the mic on stop and thread switch', async () => {
    class Recognition {
      static available = vi.fn(async () => 'available')
      processLocally = false
      onresult: ((event: SpeechRecognitionEventLike) => void) | null = null
      start = vi.fn()
      stop = vi.fn()
      abort = vi.fn()
      constructor() { instances.push(this) }
    }
    const instances: Recognition[] = []
    vi.stubGlobal('SpeechRecognition', Recognition)
    const { host, update, onDraft, onSend } = await mount({ draft: '原草稿' })
    const mic = host.querySelector<HTMLButtonElement>('[data-testid="composer-voice-button"]')!
    expect(Recognition.available).toHaveBeenCalledWith({ langs: ['zh-CN'], processLocally: true })
    expect(mic.previousElementSibling?.tagName).toBe('TEXTAREA')
    expect(mic.nextElementSibling?.classList.contains('ln-send-button')).toBe(true)
    act(() => mic.click())
    expect(instances[0].processLocally).toBe(true)
    expect(mic.getAttribute('aria-pressed')).toBe('true')
    await update({ draft: '改过的' })
    const results = ['第一段', '第二段', '临时'].map((transcript, index) => ({ 0: { transcript }, isFinal: index !== 2 }))
    act(() => { instances[0].onresult?.({ results }); instances[0].onresult?.({ results }) })
    expect(onDraft.mock.calls).toEqual([['改过的第一段'], ['改过的第一段第二段']])
    act(() => mic.click())
    expect(instances[0].abort).toHaveBeenCalledOnce()
    expect(mic.getAttribute('aria-pressed')).toBe('false')
    act(() => mic.click())
    const late = instances[1].onresult!
    await update({ item: item({ id: 'another', threadId: 'another' }), draft: '' })
    expect(instances[1].abort).toHaveBeenCalledOnce()
    act(() => late({ results }))
    expect(onDraft).toHaveBeenCalledTimes(2)
    expect(onSend).not.toHaveBeenCalled()
  })
})
