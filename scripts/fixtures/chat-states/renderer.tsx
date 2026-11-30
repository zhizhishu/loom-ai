import { createRoot } from 'react-dom/client'
import type { AgentRunView, ThreadSnapshot } from '@contracts'
import type { AgentProfile, ConversationItem } from '../../../apps/desktop/src/renderer/src/loom-native/types'
import { ConversationView } from '../../../apps/desktop/src/renderer/src/loom-native/ConversationView'
import { ThreadClientProvider, type ThreadClient } from '../../../apps/desktop/src/renderer/src/camp-client'
import '../../../apps/desktop/src/renderer/src/loom-native/native.css'
import '../../../apps/desktop/src/renderer/src/loom-native/product.css'
import '../../../apps/desktop/src/renderer/src/styles.css'

const at = '2026-11-30T10:00:00.000Z'
const agent: AgentProfile = {
  agentId: 'a1', displayName: '林澈', avatarRef: null, accent: null, teamRole: '主助手', professionalResponsibilities: '',
  personalityTraits: [], workingPrinciples: '', growthTopic: '', defaultCapabilities: [], presence: 'present',
  runtimeConfiguration: null, runtimeReadiness: { status: 'runtime_not_configured', blockers: [] }, memberOrder: 0, version: 1,
  createdAt: at, updatedAt: at, removedAt: null
}
const snapshot = (agentRuns: AgentRunView[] = []): ThreadSnapshot => ({
  schemaVersion: 9,
  throughGlobalSequence: 1,
  thread: { id: 'th-1', title: '林澈', defaultLeadAgentId: 'a1', projectPath: '/workspace/loom', projectBindingKind: 'directory', version: 1 },
  members: [{ agentId: 'a1', displayName: '林澈', avatarRef: null, teamRole: '主助手', accent: null, membershipStatus: 'active', leaveRequestedAt: null, profilePresence: 'present', memberOrder: 0, isDefaultLead: true, version: 1 }],
  membershipReconciliations: [], tasksEnabled: false, tasks: [], memberCreations: [], messages: [], messageDeliveries: [], turns: [],
  agentRuns, executionEvidence: [], agentRunFileChanges: [], agentRunImages: [], approvals: [], contextManifests: [], actions: [], timeline: []
} as unknown as ThreadSnapshot)
const failedRun: AgentRunView = {
  id: 'run-failed', threadTurnId: null, conversationId: 'th-1', agentId: 'a1', taskId: null,
  responsibilityKey: 'k', responsibilityGeneration: 0, purpose: '', completionRole: 'required', status: 'failed', waitReason: null,
  cancelRequestedAt: null, cancelReasonCode: null, cancelAcknowledgedAt: null, terminalResolutionSource: null,
  terminalReasonCode: 'runtime_not_configured', failure: null, runtimeModel: null, executionEpoch: 0,
  permissionSemantics: 'core_enforced_v1', invocationKind: 'direct', triggerDeliveryGeneration: 0,
  a2aParentAgentRunId: null, a2aRootAgentRunId: null, a2aDepth: 0, executionEvidenceCount: 0,
  executionEvidenceChangeSequence: 0, hasUnsettledExternalEffects: false, workspace: null,
  startingGitObservation: null, endingGitObservation: null, version: 1, createdAt: at, startedAt: at,
  endedAt: '2026-11-30T10:01:00.000Z', updatedAt: '2026-11-30T10:01:00.000Z', anchorMessageId: null
} as unknown as AgentRunView
const item: ConversationItem = { id: 'th-1', title: '林澈', subtitle: '', agentId: 'a1', threadId: 'th-1', missionId: null, unread: false, updatedAt: null }
const client = { request: async () => ({ enabled: false, headsUpAfterSequence: 0, observedThroughChangeSequence: 0 }), platform: 'linux', attachments: { kind: 'native' } } as unknown as ThreadClient
const params = new URLSearchParams(location.search)
const state = params.get('state') ?? 'empty'
const loading = state === 'loading'
const thread = loading ? null : snapshot(state === 'failed' ? [failedRun] : [])
createRoot(document.getElementById('root')!).render(<main className="ln-app chat-state-fixture" data-theme="day" style={{ height: '100vh', display: 'flex' }}>
  <ThreadClientProvider client={client}><ConversationView item={item} snapshot={thread} agents={[agent]} bundles={[]} loading={loading} sending={false}
    draft="" files={[]} error={state === 'error' ? '网关暂时不可用，请检查连接。' : null}
    onDraft={() => {}} onFiles={() => {}} onSend={() => {}} onProfile={() => {}} onArtifact={() => {}}
    onShowSidebar={() => {}} sidebarHidden={false} onShowWork={() => {}} inspectorHidden={true}
    onAttachment={() => {}} onResolveApproval={() => {}} approvalBusy={false} />
</ThreadClientProvider></main>)
