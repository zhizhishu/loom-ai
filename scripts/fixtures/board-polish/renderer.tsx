import { createRoot } from 'react-dom/client'
import type { AgentProfile, MemoryLibraryView, MemoryRecord, MissionRecord, WorkBundle } from '@contracts'
import type { ThreadClient } from '../../../apps/desktop/src/renderer/src/camp-client'
import { ThreadClientProvider } from '../../../apps/desktop/src/renderer/src/camp-client'
import { BotBoard } from '../../../apps/desktop/src/renderer/src/loom-native/BotBoard'
import { MemoryLibrary } from '../../../apps/desktop/src/renderer/src/MemoryLibrary'
import { initializeInterfaceLanguage } from '../../../apps/desktop/src/renderer/src/interface-language'
import '../../../apps/desktop/src/renderer/src/loom-native/native.css'
import '../../../apps/desktop/src/renderer/src/loom-native/product.css'
import '../../../apps/desktop/src/renderer/src/loom-native/settings-page.css'
import '../../../apps/desktop/src/renderer/src/memory-workspace.css'
import '../../../apps/desktop/src/renderer/src/styles.css'

const at = '2026-11-30T00:00:00Z'
const agent = (agentId: string, displayName: string, readiness: AgentProfile['runtimeReadiness']['status'] = 'ready'): AgentProfile => ({
  agentId, displayName, avatarRef: null, accent: null, teamRole: '助手', professionalResponsibilities: '',
  personalityTraits: [], workingPrinciples: '', growthTopic: '', defaultCapabilities: [], presence: 'present',
  runtimeConfiguration: null, runtimeReadiness: { status: readiness, blockers: [] }, memberOrder: 0, version: 1,
  createdAt: at, updatedAt: at, removedAt: null
})
const agents = [agent('a1', '林澈'), agent('a2', '小满')]
const mission = (missionId: string, title: string, over: Partial<MissionRecord> = {}): MissionRecord => ({
  missionId, title, description: '', status: 'in_progress', sourceMessageId: null, number: 1, hasUnread: false,
  threadId: `thread-${missionId}`, projectPath: '/workspace/loom', projectBindingKind: 'quick_chat', detailsVersion: 1,
  tags: [], attachments: [], createdAt: at, updatedAt: at, memberAgentIds: ['a1'], defaultLeadAgentId: 'a1',
  runningAgentIds: [], startAvailable: false, workspaceEverCreated: false, workspaceResourcesPresent: false,
  cleanupAvailable: false, ...over
}) as MissionRecord
const workMission = mission('m1', '整理本周协作成果', { runningAgentIds: ['a1'] })
const reviewMission = mission('m2', '记忆页视觉打磨')
const bundles: WorkBundle[] = [
  {
    mission: workMission,
    plan: { planId: 'p1', missionId: 'm1', goal: workMission.title, acceptanceCriteria: { version: 'v1', criteria: [] }, createdAt: at, revision: 1 },
    tasks: [
      { taskId: 't1', planId: 'p1', title: '汇总运行结果', description: '', assigneeAgentId: 'a1', status: 'done', acceptanceCriteria: { version: 'v1', criteria: [] }, blockedReason: null, createdAt: at, updatedAt: at, revision: 1 },
      { taskId: 't2', planId: 'p1', title: '校对发布说明', description: '', assigneeAgentId: 'a1', status: 'ready', acceptanceCriteria: { version: 'v1', criteria: [] }, blockedReason: null, createdAt: at, updatedAt: at, revision: 1 }
    ],
    candidates: [], artifacts: [], reviews: [], verifications: []
  } as WorkBundle,
  {
    mission: reviewMission,
    plan: { planId: 'p2', missionId: 'm2', goal: reviewMission.title, acceptanceCriteria: { version: 'v1', criteria: [] }, createdAt: at, revision: 1 },
    tasks: [{ taskId: 't3', planId: 'p2', title: '复核界面改动', description: '', assigneeAgentId: 'a2', status: 'done', acceptanceCriteria: { version: 'v1', criteria: [] }, blockedReason: null, createdAt: at, updatedAt: at, revision: 1 }],
    candidates: [{ candidateId: 'c3', taskId: 't3', agentRunId: 'run-c3', contentHash: 'sha256:x', evidenceIds: ['art3'], acceptanceCriteria: { version: 'v1', criteria: [] }, previousCandidateId: null, verificationStatus: 'verified', acceptanceStatus: 'accepted', createdAt: at }],
    artifacts: [{ artifactId: 'art3', planId: 'p2', taskId: 't3', agentRunId: 'run-c3', relativePath: 'out/视觉复核.md', sha256: 'sha256:a', sizeBytes: 1, contentType: 'text/markdown', creatorId: 'a2', createdAt: at }],
    reviews: [], verifications: []
  } as WorkBundle
]
const memory = (id: string, body: string, over: Partial<MemoryRecord> = {}): MemoryRecord => ({
  id, scope: 'hearth', kind: 'preference', creationOrigin: id === 'mem2' ? 'agent' : 'user', companionAgentId: null,
  relationshipAgentIds: [], direction: null, directedActorAgentId: null, lifecycle: 'active', currentRevisionId: `rev-${id}`,
  currentBody: body, currentBodyUtf8Bytes: body.length, currentRetrievalKeys: ['协作', '界面'], reviewAfter: null,
  reviewDue: id === 'mem2', outgoingSuccessorIds: [], incomingPredecessorIds: [], version: 1, createdAt: at, updatedAt: at,
  retiredAt: null, forgottenAt: null, revisions: [], ...over
})
const library: MemoryLibraryView = {
  memories: [
    memory('mem1', '重要决定先写清楚依据，再给执行建议。'),
    memory('mem2', '队员形成的偏好：汇报要短，先结论后证据。'),
    memory('mem3', '界面评审时优先检查键盘焦点和窄屏溢出。', { scope: 'companion', companionAgentId: 'a1' })
  ],
  capacities: []
}
const request = async <T,>(method: string): Promise<T> => {
  if (method === 'preferences.tasks.get') return { enabled: false, headsUpAfterSequence: 0, observedThroughChangeSequence: 0 } as T
  if (method === 'memory.list') return structuredClone(library) as T
  if (method === 'memory.hearthReviewItems.list') return [] as T
  throw new Error('Unexpected fixture request: ' + method)
}
const client = { request, platform: 'linux', attachments: { kind: 'native' }, exportMonitoring: async () => ({ exported: false }), exportDiagnostics: async () => ({ exported: false }) } as unknown as ThreadClient
const params = new URLSearchParams(location.search)
if (params.get('lang') === 'en') initializeInterfaceLanguage({ interfaceLanguagePreference: 'en', interfaceLanguage: 'en', systemLanguage: 'en', languageRevision: 1, readError: null })
const view = params.get('view') ?? 'board'
createRoot(document.getElementById('root')!).render(<main className="ln-shell ln-app" data-theme="day">
  {view === 'memory'
    ? <ThreadClientProvider client={client}><div className="ln-settings memory-fixture" style={{ width: 'min(1120px, calc(100vw - 48px))', margin: '24px auto', boxSizing: 'border-box' }}><MemoryLibrary agents={agents}/></div></ThreadClientProvider>
    : <BotBoard open agents={agents} conversations={[]} missions={[workMission, reviewMission]} bundles={bundles} error={null} refresh={async()=>{}} onOpen={()=>{}} onClose={()=>{}} onCreate={()=>{}}/>}
</main>)
