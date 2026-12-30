import type { BusinessEnvironment } from '@/business-environment'
import type { ThreadClient } from '@/camp-client'

const at = '2026-01-01T10:00:00Z', end = '2026-01-01T10:01:00Z'
const agents = ['绘图助手', '审阅助手'].map((displayName, i) => ({
  displayName, agentId: 'agent-' + i, teamRole: i ? '审阅' : '主助手', memberOrder: i,
  avatarRef: null, accent: null, presence: 'present', removedAt: null, createdAt: at, updatedAt: at, version: 1,
  professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '', defaultCapabilities: [],
  runtimeConfiguration: null, runtimeReadiness: { status: 'runtime_not_configured', blockers: [] }
}))
const thread = { id: 'team', title: '产品设计群聊', projectPath: '/workspace', projectBindingKind: 'directory', defaultLeadAgentId: agents[0].agentId, version: 1 }
const members = agents.map((a, i) => ({ ...a, profilePresence: 'present', membershipStatus: 'active', isDefaultLead: !i, leaveRequestedAt: null }))
const run = { id: 'run', agentId: agents[0].agentId, conversationId: thread.id, status: 'succeeded', executionEpoch: 1,
  executionEvidenceCount: 2, executionToolCount: 1, executionEvidenceChangeSequence: 2, anchorMessageId: 'question',
  createdAt: at, startedAt: at, endedAt: end, updatedAt: end, version: 1, taskId: null, threadTurnId: null, cancelRequestedAt: null }
const column = 'long_unbroken_cell_'.repeat(9)
const markdown = ['检查结果如下。', '', '| 项目 | 编号 | 日期 | 作者 | 校对 | 版本 | 状态 | 记录 |', '| --- | --- | --- | --- | --- | --- | --- | --- |', '| 宽列 | A1 | 12月 | 小林 | 小夏 | 3 | 就绪 | ' + column + ' |', '', '```text', 'geometry_'.repeat(36), '```'].join('\n')
const messages = [
  { id: 'question', sequence: 1, authorType: 'user', authorId: 'user', body: '请帮我检查这份记录。', createdAt: at, sourceAgentRunId: null,
    attachments: [{ id: 'file', displayName: '检查记录.txt', kind: 'file', mediaType: 'text/plain', byteSize: 48, previewKind: 'none', availability: 'available' }] },
  { id: 'answer', sequence: 2, authorType: 'agent', authorId: agents[0].agentId, sourceAgentRunId: run.id, body: markdown, createdAt: end, attachments: [] }
].map(m => ({ ...m, version: 1, withdrawn: false }))
const approval = { id: 'approval', threadId: thread.id, agentRunId: 'pending-run', agentId: agents[1].agentId, actionKind: 'file_read',
  actionSummary: '读取检查记录', status: 'pending', version: 1, requestedAt: new Date(Date.now() - 300_000).toISOString(), options: [
    { kind: 'allow_once', optionId: 'core.allow_once', label: '允许一次' }, { kind: 'deny', optionId: 'core.deny', label: '拒绝' }] }
const snapshot = { schemaVersion: 9, throughGlobalSequence: 6, thread, members, messages, agentRuns: [run], approvals: [approval],
  executionEvidence: [{ agentRunId: run.id, executionEpoch: 1, sequence: 1, occurredAt: at, eventType: 'agent.thought.block', payload: { itemId: 'visible-summary', text: '核对了表格的列宽。' } }],
  tasksEnabled: false, tasks: [], membershipReconciliations: [], memberCreations: [], messageDeliveries: [], turns: [], agentRunFileChanges: [], agentRunImages: [] }

let pendingApproval = true
export function showPendingApproval(value: boolean) {
  pendingApproval = value
  window.dispatchEvent(new Event('focus'))
}

// Opt-in gallery scenarios reuse this local fixture; the default matrix never sets it.
let galleryMode: 'single' | 'multi' | null = null
let galleryStart = at
let withReport = false
export function setGalleryMode(mode: 'single' | 'multi', report = false) {
  galleryMode = mode
  withReport = mode === 'single' && report
  // A live example starts one minute before opening, not at the fixed archive date.
  galleryStart = new Date(Date.now() - 60_000).toISOString()
}
const galleryThread = () => galleryMode === 'single' ? { ...thread, id: 'single', title: '单聊 · 产品检查' } : thread
const galleryRun = (id: string, agentId: string) => {
  const t = galleryThread()
  return { ...run, id, agentId, conversationId: t.id, status: 'running', endedAt: null,
    createdAt: galleryStart, startedAt: galleryStart, updatedAt: galleryStart,
    executionEvidenceCount: 2, executionToolCount: 1, executionEvidenceChangeSequence: 1 }
}
function gallerySnapshot() {
  const single = galleryMode === 'single'
  const t = galleryThread()
  const runs = single ? [galleryRun('run-live', agents[0].agentId)]
    : [galleryRun('run-a', agents[0].agentId), galleryRun('run-b', agents[1].agentId)]
  const liveMessage = { ...messages[1], createdAt: galleryStart, authorId: runs[0].agentId, sourceAgentRunId: runs[0].id,
    body: single ? '正在核对检查记录与表格列宽，稍后给出结论。' : '我与审阅助手分头核对，稍后汇总结果。' }
  return { ...snapshot, throughGlobalSequence: 8, thread: t, members: single ? members.slice(0, 1) : members,
    messages: [{ ...messages[0], createdAt: galleryStart }, liveMessage], agentRuns: runs, approvals: [],
    executionEvidence: runs.map((live, i) => ({ agentRunId: live.id, executionEpoch: 1, sequence: 1, occurredAt: galleryStart,
      eventType: 'agent.thought.block', payload: { itemId: 'visible-summary-' + i, text: i ? '核对表格的分工。' : '核对表格的列宽。' } })) }
}
// The live transcript reads a separate execution window. Never route fixture
// requests to a Host, and don't let an invalid thread or run look successful.
function galleryExecution(method: string, params: unknown) {
  const query = params as { threadId?: string; agentRunId?: string; beforeSequence?: number | null;
    afterSequence?: number; afterChangeSequence?: number; groupSequence?: number } | undefined
  const live = galleryMode && gallerySnapshot().agentRuns.find(row => row.id === query?.agentRunId)
  if (!live || query?.threadId !== live.conversationId) throw Error('Gallery execution scope mismatch')
  const agentRunId = live.id
  const meta = { schemaVersion: 3, threadId: live.conversationId, agentRunId,
    throughSequence: 2, throughChangeSequence: 1, hasMore: false }
  const id = agentRunId + '-read'
  const evidence = [{ id, agentRunId, executionEpoch: live.executionEpoch, sequence: 2,
    eventType: 'runtime.action', kind: 'tool_call', phase: 'completed', occurredAt: galleryStart,
    payload: { runtimeFileOperation: { schemaVersion: 2, status: 'available', operationKind: 'read', path: '检查记录.txt' } },
    contentBlobId: null, contentByteCount: 0, isTruncated: false,
    canonical: { operationId: id, activityDomain: 'file', semanticKind: 'file.read', toolName: 'Read',
      presentationHint: '阅读文件', diffProjection: null, phase: 'terminal', outcome: 'succeeded',
      credibility: 'runtime_structured', coverageLevel: 'fine_grained', sourceAuthority: 'runtime',
      sourceEvidenceIds: [id], classifierVersion: 'v1', firstEvidenceSequence: 2, lastEvidenceSequence: 2, revision: 1 } }]
  const block = { key: id, kind: 'toolGroup', sequence: 2, lastSequence: 2, changeSequence: 1, toolCount: 1,
    counts: { completed: 1, failed: 0, stopped: 0, recorded: 0, running: 0, waiting: 0 }, evidence }
  const { groupSequence, beforeSequence = null, afterSequence, afterChangeSequence } = query
  if (groupSequence != null && groupSequence !== block.sequence) throw Error('Unknown gallery tool group')
  if (method === 'agentRunExecution.changes') {
    if (afterChangeSequence !== 0 && afterChangeSequence !== 1) throw Error('Invalid gallery change cursor')
    const changes = { ...meta, requestedAfterChangeSequence: afterChangeSequence, nextAfterChangeSequence: 1 }
    return groupSequence != null ? { ...changes, groupSequence, evidence: afterChangeSequence ? [] : evidence }
      : { ...changes, blocks: afterChangeSequence ? [] : [block], refreshedBlocks: [] }
  }
  const page = { ...meta, requestedBeforeSequence: beforeSequence, requestedAfterSequence: afterSequence ?? null,
    nextBeforeSequence: null, nextAfterSequence: null }
  const included = (beforeSequence == null || beforeSequence > block.sequence) && (afterSequence == null || afterSequence < block.sequence)
  return groupSequence != null ? { ...page, groupSequence, evidence: included ? evidence : [] }
    : { ...page, blocks: included ? [block] : [], activeBlocks: [] }
}
// Archive evidence is opt-in and scoped to one synthetic conversation. The ordinary
// geometry matrix and the pre-existing live-chat examples still return no missions.
const reportMissionId = 'gallery-mission'
const reportId = 'gallery-report'
const reportPath = '跨端发布检查记录.txt'
const reportBody = '交付前检查\n\n桌面与手机分别核对排版、中文换行和可点击范围。\n\n待复核\n\n切换到专注阅读后，保留原来的正文位置、引用与草稿。'
function reportBundle() {
  return { missionId: reportMissionId, plan: null,
    tasks: [{ taskId: 'check', title: '交付前检查', description: '', status: 'in_review', assigneeAgentId: null }],
    artifacts: { artifacts: [{ artifactId: reportId, relativePath: reportPath, contentType: 'text/plain', taskId: 'check',
      agentRunId: 'archived', sha256: 'a'.repeat(64), sizeBytes: new TextEncoder().encode(reportBody).length, createdAt: at }] },
    candidates: [{ candidateId: 'report-v1', taskId: 'check', agentRunId: 'archived', evidenceIds: [reportId],
      contentHash: 'a'.repeat(64), previousCandidateId: null, acceptanceCriteria: { version: 'v1', criteria: [] },
      acceptanceStatus: 'pending', verificationStatus: 'unverified', createdAt: at }],
    reviews: [], verifications: [],
    control: { missionId: reportMissionId, policy: null, stageReviews: [], dispatches: [], evaluatedAt: at } }
}
const request = async (method: string, params?: unknown) => {
  switch (method) {
    case 'runtime.status.get': {
      if (!galleryMode) throw Error('Not provided by geometry fixture: ' + method)
      const states = [['pi', 'ready'], ['codex-cli', 'authentication_required'], ['deepseek-harness', 'found_uninspected']]
      return { hostPlatform: 'linux-x64', runtimePlatformAdmission: states.map(([runtimeKind]) =>
        ({ runtimeKind, platform: 'linux-x64', status: 'qualified' })),
        runtimeDeploymentSelection: Object.fromEntries(states.map(([kind]) => [kind, true])),
        runtimeAvailability: states.map(([runtimeKind, status]) => ({ runtimeKind, status, checking: false,
          discovery: { discoveryStatus: 'found' }, installationId: null, failure: null, diagnosticCode: null, reportedVersion: null })) }
    }
    case 'skills.list':
      if (!galleryMode) throw Error('Not provided by geometry fixture: ' + method)
      return []
    case 'members.list': return agents
    case 'memory.list': return { memories: [], capacities: [] }
    case 'memory.hearthReviewItems.list': return []
    case 'navigation.snapshot': return { schemaVersion: 3, projects: [], quickChat: { recentThreads: [{ ...galleryThread(), defaultLead: agents[0], lastActivityAt: galleryMode ? galleryStart : end }], totalThreadCount: 1 } }
    case 'threads.open': {
      if (!galleryMode) return { ...snapshot, approvals: pendingApproval ? [approval] : [] }
      const requested = (params as { threadId?: string } | undefined)?.threadId
      if (requested !== galleryThread().id) throw Error('Gallery thread mismatch: ' + requested)
      return gallerySnapshot()
    }
    case 'agentRunExecution.page': case 'agentRunExecution.changes': return galleryExecution(method, params)
    case 'chat.muse.fastloop': {
      if (!galleryMode) throw Error('Not provided by geometry fixture: ' + method)
      const requested = (params as { threadId?: string; isolate?: boolean } | undefined)
      if (requested?.threadId !== galleryThread().id || requested?.isolate !== true) throw Error('Gallery fastloop scope mismatch: ' + requested?.threadId)
      return { isolated: true, threadId: galleryThread().id, text: '尚未发现阻塞，当前核对正常进行。' }
    }
    case 'camps.memberTimeline': return galleryMode === 'single' ? [] : [{ eventId: 'joined', eventType: 'camp.member_added', payload: { agentId: agents[1].agentId }, createdAt: at, globalSequence: 2 }]
    case 'missions.list': return withReport ? [{ missionId: reportMissionId, title: '跨端发布检查', description: '',
      threadId: galleryThread().id, defaultLeadAgentId: agents[0].agentId, memberAgentIds: [agents[0].agentId],
      hasUnread: false, runningAgentIds: [], updatedAt: at, createdAt: at, tags: [], attachments: [] }] : []
    case 'loom.bundles.getMany': {
      const ids = (params as { missionIds?: unknown })?.missionIds
      if (!withReport || !Array.isArray(ids) || ids.length !== 1 || ids[0] !== reportMissionId) throw Error('Gallery bundle scope mismatch')
      return { bundles: [reportBundle()] }
    }
    case 'loom.artifact.preview': {
      const query = params as { missionId?: string; artifactId?: string } | undefined
      if (!withReport || query?.missionId !== reportMissionId || query?.artifactId !== reportId) throw Error('Gallery preview scope mismatch')
      return { relativePath: reportPath, text: reportBody }
    }
    case 'threads.hiddenList': case 'thread.workspace.files': case 'pi.extensionUi.pending': case 'runtime.installations.list': return []
    case 'action.grants.list': return { grants: [{ id: 'pass', threadId: galleryThread().id, actionKind: 'file_read', target: null, scope: 'session', grantedAt: 1, expiresAt: null }] }
    case 'preferences.tasks.get': return { enabled: false, headsUpAfterSequence: 0, observedThroughChangeSequence: 0 }
    case 'notifications.preference.get': return { headsUpEnabled: true, approvalHeadsUpEnabled: true, userMentionHeadsUpEnabled: true, turnCompletedHeadsUpEnabled: true, turnIncompleteHeadsUpEnabled: true, singleChatHeadsUpEnabled: true, missionNeedsYouHeadsUpEnabled: true, missionStatusHeadsUpEnabled: true, taskStatusHeadsUpEnabled: true, missionStatuses: [], taskStatuses: [], version: 1, updatedAt: at }
    case 'mcp.config.get': return { exists: true, configDigest: 'fixture-revision', path: '', permissionIssue: false, servers: [{
      serverId: 'fixture', name: galleryMode ? 'github-mcp' : 'Fixture', enabled: true,
      assignedAgentIds: galleryMode ? [agents[0].agentId] : [], source: 'manual', riskLevel: 'standard', riskAcknowledged: false,
      executionLocation: 'host', transport: 'streamable_http', endpoint: 'https://fixture.invalid/', definitionJson: '{}' },
      ...(galleryMode ? [{ serverId: 'fixture-local', name: 'filesystem-mcp', enabled: false, assignedAgentIds: [],
        source: 'manual', riskLevel: 'standard', riskAcknowledged: false, executionLocation: 'node', transport: 'stdio',
        definitionJson: '{}' }] : [])] }
    case 'mcp.servers.probe': return { status: 'reachable', classification: 'mcp_discover', latencyMs: 5, httpStatus: 200 }
    default: throw Error('Not provided by geometry fixture: ' + method)
  }
}
export const client = { request, platform: 'linux', attachments: { kind: 'download' }, composerAttachments: {},
  onEvent: () => () => {}, pushNotifications: { status: async () => ({ webPushEnabled: false, applicationServerKey: null, subscriptionCount: 0,
    thisDeviceSubscribed: false, keyManagementAllowed: true, vapidStored: false, vapidSource: 'settings', browserSupportsPush: false,
    bark: { server: null, keyConfigured: false, source: 'settings' } }) }
} as unknown as ThreadClient
const account = {
  load: async () => ({ user: { userId: 'fixture-user', account: 'fixture', displayName: '检查员', role: 'owner', status: 'active' }, credentials: [],
    devices: ['本机电脑','另一台电脑'].map((label,i) => ({ deviceId:'device-'+i, label, current:i===0, revokedAt:null, pairedAt:1, lastUsedAt:2 })) }),
  revokeDevice: async () => { throw Error('Read-only fixture') }
}

/** Only the Host is synthetic: the Web entry owns login, restoration, its
 * subscription effect, backoff and navigation reads exactly as in production. */
export function installLiveHost(): void {
  const injectFailures = location.hash.startsWith('#login-ticket=')
  const session = { protocolVersion: 6, token: 'a'.repeat(64), clientId: 'c'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'geometry' }
  const live = { attempts: 0, statuses: [] as number[], navigationReads: 0, sessions: 0, reply: null as (() => void) | null }
  let mount!: () => void
  const identity = new Promise<void>(resolve => { mount = resolve })
  Object.assign(window, { geometryLive: live, geometryMountAdapter: mount })
  const original = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href)
    if (url.origin !== location.origin || !url.pathname.startsWith('/api/')) return original(input, init)
    switch (url.pathname) {
      case '/api/v1/auth/status':
        return Response.json({ providers: { github: false, google: false }, bootstrapLocked: true, ownerGithubRequired: false, ownerGithubBound: false, allowMemberLogin: true })
      case '/api/v1/auth/me':
        // Hold WebEntry.openWorkspace at its final identity read until the
        // first real SSE fetch is in flight, even on machines with warm chunks.
        if (injectFailures) await identity
        return Response.json(await account.load())
      case '/api/v1/session': live.sessions++; return Response.json(session)
      case '/api/v1/login-ticket': return Response.json(session)
      case '/api/v1/request': {
        const { operation } = JSON.parse(String(init?.body))
        try {
          const result = await request(operation)
          if (operation === 'navigation.snapshot') live.navigationReads++
          return Response.json({ result })
        } catch { return Response.json({ error: { code: 'geometry_not_provided' } }) }
      }
      case '/api/v1/events': {
        const attempt = ++live.attempts
        const signal = init?.signal
        if (injectFailures && attempt <= 3) {
          await new Promise<void>((resolve, reject) => {
            const abort = () => reject(new DOMException('Subscription closed', 'AbortError'))
            if (signal?.aborted) return abort()
            signal?.addEventListener('abort', abort, { once: true })
            live.reply = () => { signal?.removeEventListener('abort', abort); live.reply = null; resolve() }
          })
        }
        if (injectFailures && attempt <= 2) {
          live.statuses.push(429)
          return Response.json({ error: { code: 'subscription_capacity' } }, { status: 429, headers: { 'Retry-After': '1' } })
        }
        live.statuses.push(200)
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('event: resync\ndata: {}\n\n'))
            signal?.addEventListener('abort', () => controller.close(), { once: true })
          }
        }), { headers: { 'Content-Type': 'text/event-stream' } })
      }
      default: return Response.json({ error: { code: 'geometry_not_provided' } }, { status: 404 })
    }
  }
}

export const environment = { client, account, preferences: { generalPreferences: { get: async () => ({ ownerPermissions: {} }) } } } as unknown as BusinessEnvironment
