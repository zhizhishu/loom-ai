import { useEffect, useState } from 'react'
import { botMemberAvatarRef } from '@contracts'
import { createRoot } from 'react-dom/client'
import type { AgentProfile, AutomationRunSummary, AutomationView, CoreEvent, ProjectNavigationGroup, RovaiApi, ThemeId } from '@contracts'
import { AutomationWorkspace } from '../../../apps/desktop/src/renderer/src/AutomationWorkspace'
import { ThreadNavigation } from '../../../apps/desktop/src/renderer/src/ThreadNavigation'
import { WindowDragStrip } from '../../../apps/desktop/src/renderer/src/App'
import { defaultThreadNaming } from '../../../apps/desktop/src/renderer/src/automation-thread-naming'
import { templates } from '../../../apps/desktop/src/renderer/src/automation-workspace-model'
import { applyAppearanceSnapshot } from '../../../apps/desktop/src/renderer/src/theme'
import { DEFAULT_APPEARANCE, THEME_MODES } from '../../../apps/desktop/src/shared/appearance'
import '../../../apps/desktop/src/renderer/src/styles.css'

// Production Renderer with deterministic, memory-only RPC responses. No Core, credentials or Runtime.
const params = new URLSearchParams(location.search)
const theme = params.get('theme') === 'night' ? 'night' : 'day'
applyAppearanceSnapshot(document.documentElement, { ...DEFAULT_APPEARANCE, preference: theme, resolvedTheme: theme })
const now = '2026-09-07T01:00:00Z'
// Fixture-only managed asset behind the bot refs; it never leaves this page.
const FIXTURE_AVATAR_ASSET = '2b945f3f-4b45-4ae5-92b2-739fce600338'
const FIXTURE_AVATAR_SHAPES = ['book', 'cat', null] as const
const agents: AgentProfile[] = [
  ['成员甲', '工程实现'], ['成员乙', '技术写作'], ['成员丙', '产品设计']
].map(([displayName, teamRole], memberOrder) => ({
  agentId: `agent_${memberOrder + 1}`, displayName, teamRole,
  avatarRef: FIXTURE_AVATAR_SHAPES[memberOrder]
    ? botMemberAvatarRef(FIXTURE_AVATAR_SHAPES[memberOrder]!, memberOrder === 0 ? '#1f7cf2' : '#f97316', FIXTURE_AVATAR_ASSET)
    : null,
  accent: null,
  professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '', defaultCapabilities: [],
  presence: 'present', runtimeConfiguration: { adapterKind: 'codex-cli', model: { mode: 'explicit', modelId: 'gpt-5.4', options: {} }, permissions: { adapterKind: 'codex-cli', schemaVersion: 1, values: {} } },
  runtimeReadiness: { status: 'ready', blockers: [] }, memberOrder, version: 1, createdAt: now, updatedAt: now, removedAt: null
}))
const projects: ProjectNavigationGroup[] = [{ projectKey: '/workspace/rovai-ai', projectPath: '/workspace/rovai-ai', name: 'rovai-ai', lastActivityAt: now, lastActivityGlobalSequence: 0, totalCount: 0, recentThreads: [] }]
const history: Record<string, AutomationRunSummary[]> = {}
let automations: AutomationView[] = Object.entries(templates).map(([id, template], index) => {
  history[id] = Array.from({ length: 24 }, (_, position): AutomationRunSummary => {
    const status = position === 0 ? 'running' : position === 1 ? 'skipped' : position === 2 ? 'failed' : 'completed'
    const createdAt = new Date(Date.parse(now) - position * 86_400_000).toISOString()
    return { runId: `${id}-run-${position}`, status, reason: status === 'skipped' ? 'overlap' : status === 'failed' ? 'timeout' : null,
      threadId: status === 'skipped' ? null : `fixture-camp-${position}`, resultMessageId: status === 'completed' ? `message-${position}` : null,
      scheduledFor: createdAt, createdAt, endedAt: status === 'running' ? null : createdAt, notificationStatus: position === 3 ? 'failed' : 'none' }
  })
  return { automationId: id, version: 1, name: template.name, prompt: template.prompt, schedule: template.schedule, threadNaming: defaultThreadNaming(),
    enabled: index !== 2, memberId: agents[index].agentId, projectRef: { kind: 'directory', path: projects[0].projectPath }, notifyChannels: [],
    nextRunAt: index === 2 ? null : '2026-09-08T01:00:00Z', lastRun: history[id][0], createdAt: now, updatedAt: now }
})
if (params.has('empty')) automations = []
if (params.has('no-members')) agents.splice(0)
let failNextSave = params.has('save-failure')
let conflictNextSave = params.has('conflict')
let failNextList = params.has('load-failure')
const listeners = new Set<(event: CoreEvent) => void>()
const calls: Array<{ method: string; command: unknown }> = []
let heldSave: Promise<void> | null = null
let releaseSave: (() => void) | null = null
Object.assign(window, { automationSplitterTest: {
  theme: (resolvedTheme: 'day' | 'night') => applyAppearanceSnapshot(document.documentElement, { ...DEFAULT_APPEARANCE, preference: resolvedTheme, resolvedTheme }),
  palette: (preference: ThemeId) => applyAppearanceSnapshot(document.documentElement, { ...DEFAULT_APPEARANCE, preference, resolvedTheme: THEME_MODES[preference] }),
  failSave: () => { failNextSave = true },
  holdSave: () => { heldSave = new Promise<void>(resolve => { releaseSave = resolve }) },
  releaseSave: () => { releaseSave?.(); heldSave = null; releaseSave = null },
  definitions: () => structuredClone(automations),
  saveCount: () => calls.filter(call => call.method === 'automations.update').length
} })
const callListeners = new Set<() => void>()
function changed(): void {
  queueMicrotask(() => listeners.forEach(listener => listener({ method: 'automations.updated', params: {} } as CoreEvent)))
}
window.rovai = {
  platform: 'darwin',
  onEvent(listener: (event: CoreEvent) => void) { listeners.add(listener); return () => listeners.delete(listener) },
  channels: { get: async () => ({ channels: ['feishu', 'dingtalk'].map(kind => ({ kind, memberBots: agents.map(agent => ({ agentId: agent.agentId, publicationStatus: kind === 'feishu' ? 'published' : 'unpublished', botDisplayName: `${agent.displayName} Bot` })) })) }), onChanged: () => () => undefined },
  async request(method: string, args: Record<string, any> = {}) {
    const command = args.command ?? {}
    if (method === 'automations.list') {
      if (failNextList) { failNextList = false; throw new Error('测试：任务列表暂时无法读取') }
      return structuredClone({ automations, nextCursor: null, truncated: false })
    }
    if (method === 'automations.runs.list') {
      const offset = Number(args.cursor ?? 0)
      const records = history[args.automationId] ?? []
      const end = offset + args.limit
      return structuredClone({ runs: records.slice(offset, end), nextCursor: end < records.length ? String(end) : null, truncated: end < records.length })
    }
    calls.push({ method, command: structuredClone(command) })
    callListeners.forEach(listener => listener())
    const current = automations.find(item => item.automationId === command.automationId)
    if (method === 'automations.update' && heldSave) await heldSave
    if (method === 'automations.update' && failNextSave) { failNextSave = false; throw new Error('测试：保存失败，草稿应保留') }
    if (method === 'automations.update' && conflictNextSave && current) {
      conflictNextSave = false
      current.version += 1
      current.name = '其他位置修改的名称'
      return { status: 'rejected', code: 'command.version_conflict', payload: {} }
    }
    let result: unknown
    if (method === 'automations.create') {
      const created: AutomationView = { ...command, name: command.name.trim() || command.prompt.slice(0, 30), automationId: crypto.randomUUID(), version: 1, enabled: true, nextRunAt: null, lastRun: null, createdAt: now, updatedAt: now }
      automations.unshift(created)
      result = created
    } else if (current && method === 'automations.update') {
      if (command.expectedVersion !== current.version) return { status: 'rejected', code: 'command.version_conflict', payload: {} }
      Object.assign(current, command, { version: current.version + 1 })
      result = current
    } else if (current && method === 'automations.close') {
      Object.assign(current, { enabled: false, nextRunAt: null, version: current.version + 1 })
      result = current
    } else if (current && method === 'automations.delete') {
      automations = automations.filter(item => item !== current)
      result = {}
    } else if (current && method === 'automations.run') {
      result = { status: 'running' }
    } else throw new Error(`Unexpected fixture RPC: ${method}`)
    changed()
    return structuredClone({ status: 'applied', code: 'ok', payload: result })
  }
} as unknown as RovaiApi

function Fixture(): React.JSX.Element {
  const [, setCallRevision] = useState(0)
  useEffect(() => {
    const update = (): void => setCallRevision(revision => revision + 1)
    callListeners.add(update)
    return () => { callListeners.delete(update) }
  }, [])
  const [notice, setNotice] = useState('')
  const [key, setKey] = useState(0)
  const idle = (): void => undefined
  return <div className="app-shell">
    <WindowDragStrip page="automations" />
    <ThreadNavigation view="automations" state="ready" navigation={{ schemaVersion: 3, throughGlobalSequence: 0, quickChat: { totalCount: 0, recentThreads: [] }, projects }} activeThreadId={null}
      onNewConversation={idle} onMembers={idle} onAutomations={() => setKey(value => value + 1)} onMemory={idle} pendingMemoryCount={0} onSettings={idle}
      onOpenProject={idle} onThread={idle} onRemoveProject={async () => undefined} onRename={async () => undefined} onDelete={async () => undefined} onError={error => setNotice(String(error))} />
    <main className="content automation-content"><AutomationWorkspace key={key} agents={agents} projects={projects} defaultMemberId={agents[0]?.agentId ?? ''}
      onOpenThread={threadId => setNotice(`打开执行对话：${threadId}`)} /></main>
    {notice && <output role="status" style={{ position: 'fixed', bottom: 20, left: 290, padding: '10px 14px', color: 'var(--ink)', background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 7 }}>{notice}</output>}
    <details style={{ position: 'fixed', left: 10, bottom: 42, maxWidth: 245, fontSize: 10, color: 'var(--muted)' }}><summary>验收记录</summary><pre style={{ maxHeight: 220, overflow: 'auto' }}>{JSON.stringify(calls, null, 2)}</pre></details>
  </div>
}
const root = createRoot(document.getElementById('root')!)
root.render(<Fixture />)
import.meta.hot?.dispose(() => root.unmount())
