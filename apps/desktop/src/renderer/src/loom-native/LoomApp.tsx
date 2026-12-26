import { batchApproveOption, batchDenyOption, decisionsForApprovals, type BatchDirection } from './ApprovalDockBar'
import type { ApprovalGrant, GrantScope } from './ApprovalDrawerPanel'
import type { ChatDeliveredFile } from './chat-file-delivery'
import type { ResolveApprovalsBatchResult } from '@contracts'
import { readOutbox } from './pending-outbox-store'
import { attentionFactsFromApprovals, summarizeAttention } from './attention'
import { BotBoard } from './BotBoard'
import { PendingInbox } from './PendingInbox'
import type { AgentRunView, ActionApprovalView, LocalAttachmentOwnerLocator, StoredCommandResult,WorkspaceSelection } from '@contracts'
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { BusinessEnvironment } from '../business-environment'
import type { ArtifactSelection, ConversationItem, InspectorTab, InspectorMode, WorkItem } from './types'
import { useLoomData } from './useLoomData'
import { usePiQuestions } from './pi-questions'
import { Sidebar } from './Sidebar'
import { ConversationView } from './ConversationView'
import { Inspector, attentionFactsFromWork, flattenWork } from './Inspector'
import { refreshArtifactSelection } from './artifact-service'
import { withQuote, type ArtifactQuote } from './artifact-quote'
import { SharePortProvider } from './share-dialog'
import { Avatar } from './Avatar'
import { Icon, IconButton } from './icons'
import './native.css'
import './product.css'
import { ConfirmDialog, FormMessage, SurfaceDialog } from './Controls'
import { panelFor, modeFor, readPanelPreference } from './workspace-panel'
import { searchWorkspace } from './workspace-search'
import { WorkspaceSearch } from './WorkspaceSearch'
import type { WorkspaceDestination } from './workspace-destinations'
import { PanelResizeHandle } from './PanelResizeHandle'
import type { SettingsLeaveGuard } from './settings-navigation'
import { guardedSettingsTask } from './settings-navigation'
import { ProfileMenu } from './ProfileMenu'
import { readStoredSettingsSection, type SettingsSectionId } from './settings-sections'
import { RunStatusDialog } from './RunStatusDialog'
import { RunActivityHistory } from './RunningActivity'
import { storedPanelWidth, fittedPanelWidths, inspectorNeedsOverlay, type PanelSide, type PanelWidths } from './panel-resize'
import { SetupChecklist } from './SetupChecklist'
import { readWorkspaceDefault } from './workspace-defaults'
import { readMcpConnections } from './mcp-service'
import { normalizeRoomName, resolveRoomPermission, ROOM_NAME_MAX_LENGTH, roomPort, type RoomPort } from './room-service'
import { useInterfaceLanguage, useUiText } from '../interface-language'
import { formatThreadTitle } from '../camp-title'
import { displayAgentCopy } from '../seed-copy'
import { useAppUpdates } from '../useAppUpdates'
import { UpdateRailBadge, updateApiForShell } from './UpdateRailBadge'
import { readThreadSnapshot, type SendRecipients } from './service'
import { readRuntimeSetup, type RuntimeSetupRead } from './runtime-setup-service'
import type { RuntimeSaved } from './ComposerModelPicker'
import type { MemberRuntimeConfiguration } from '@contracts'
import { composerRecipients } from './group-mentions'

// Keep a chunk-load failure inside its own surface. A retry imports only code;
// it neither reloads the shell (and its drafts) nor repeats a workspace action.
function lazySurface<P extends object>(load: () => Promise<{ default: ComponentType<P> }>) {
  let recovered: ComponentType<P> | null = null
  function RetrySurface(props: P) {
    const t = useUiText()
    const [View, setView] = useState<ComponentType<P> | null>(() => recovered)
    const [loading, setLoading] = useState(false)
    if (View) return <View {...props}/>
    return <div className="ln-loading" role="alert">{t('加载失败')} <button type="button" disabled={loading} onClick={() => {
      setLoading(true)
      void load().then(module => {
        recovered = module.default
        setView(() => module.default)
      }, () => setLoading(false))
    }}>{t('重试')}</button></div>
  }
  return lazy<ComponentType<P>>(() => load().catch(() => ({ default: RetrySurface })))
}
const SettingsPage = lazySurface<Parameters<typeof import('./SettingsPage').SettingsPage>[0]>(() => import('./SettingsPage').then(module => ({ default: module.SettingsPage })))
const InfiniteCanvasWorkspace = lazySurface<Parameters<typeof import('./InfiniteCanvasWorkspace').InfiniteCanvasWorkspace>[0]>(() => import('./InfiniteCanvasWorkspace').then(module => ({ default: module.InfiniteCanvasWorkspace })))
const ArtifactView = lazySurface<Parameters<typeof import('./ArtifactView').ArtifactView>[0]>(() => import('./ArtifactView').then(module => ({ default: module.ArtifactView })))
const AutomationWorkspace = lazySurface<Parameters<typeof import('./AutomationWorkspace').AutomationWorkspace>[0]>(() => import('./AutomationWorkspace').then(module => ({ default: module.AutomationWorkspace })))

// Load optional editors only when opened; keep them mounted after first use so
// transport-unknown drafts cannot be discarded by closing a modal.
const AssistantStudio = lazy(() => import('./AssistantStudio').then(v => ({default:v.AssistantStudio})))
const CapabilityLibrary = lazy(() => import('./CapabilityLibrary').then(v => ({default:v.CapabilityLibrary})))
const RoomDialog = lazy(() => import('./RoomDialog').then(v => ({default:v.RoomDialog})))
const RoomMembersDialog = lazy(() => import('./RoomDialog').then(v => ({default:v.RoomMembersDialog})))

type Props = { environment: BusinessEnvironment; remoteConnection?: ReactNode; onLogout?(): void; initialStartupSnapshot?: unknown; startupStartedAtMs?: number;
  /** Web only: the linked section and the hook that keeps `?section=` in step; Desktop passes neither. */
  initialSettingsSection?: SettingsSectionId | null; onSettingsSectionChange?(section: SettingsSectionId | null): void }
type Draft = { text: string; files: File[]; quote?: ArtifactQuote | null }
type SendFailure = { message: string; diagnostic: string | null }
type PendingSend = { origin: string; submitted: Draft; consume: boolean; created: string | null; copied: boolean }
export type ComposerState = {
  drafts: ReadonlyMap<string, Draft>
  errors: ReadonlyMap<string, SendFailure>
  pending: PendingSend | null
}
type ComposerEvent =
  | { type: 'edit'; key: string; patch: Partial<Draft> }
  | { type: 'hydrate'; key: string; text: string }
  | { type: 'dismiss'; key: string }
  | { type: 'submit'; key: string; draft: Draft; consume: boolean }
  | { type: 'created'; threadId: string }
  | { type: 'resolve' }
  | { type: 'reject'; failure: SendFailure }

export function emptyComposer(): ComposerState {
  return { drafts: new Map(), errors: new Map(), pending: null }
}

/** Selection is deliberately not an input. A send owns only its submit key and a
 * thread ID explicitly acknowledged by its own creation request. */
export function transitionComposer(state: ComposerState, event: ComposerEvent): ComposerState {
  if (event.type === 'edit' || event.type === 'hydrate') {
    const entry = state.drafts.get(event.key)
    if (event.type === 'hydrate' && entry) return state
    const draft = event.type === 'hydrate' ? { text: event.text, files: [] }
      : { ...(entry ?? { text: '', files: [] }), ...event.patch }
    return { ...state, drafts: new Map(state.drafts).set(event.key, draft) }
  }
  if (event.type === 'submit' || event.type === 'dismiss') {
    if (event.type === 'submit' && state.pending) return state
    const errors = new Map(state.errors)
    errors.delete(event.key)
    return { ...state, errors, pending: event.type === 'dismiss' ? state.pending
      : { origin: event.key, submitted: event.draft, consume: event.consume, created: null, copied: false } }
  }
  const pending = state.pending
  if (!pending) return state
  if (event.type === 'created') {
    if (pending.created !== null || !event.threadId.trim()) return state
    const origin = state.drafts.get(pending.origin)
    // Even an explicitly emptied destination draft belongs to its editor.
    const copy = state.drafts.has(event.threadId) ? undefined : origin
    return { ...state, drafts: copy ? new Map(state.drafts).set(event.threadId, copy) : state.drafts,
      pending: { ...pending, created: event.threadId, copied: !!copy } }
  }
  if (event.type === 'reject') {
    const key = pending.created ?? pending.origin
    return { ...state, pending: null, errors: new Map(state.errors).set(key, event.failure) }
  }
  if (!pending.consume) return { ...state, pending: null }
  const drafts = new Map(state.drafts)
  const clearSent = (key: string) => {
    const entry = drafts.get(key)
    // Object identity also protects a user who edited away and back to identical text.
    if (entry === pending.submitted) drafts.set(key, { text: '', files: [], quote: null })
    else if (entry?.quote && entry.quote === pending.submitted.quote) drafts.set(key, { ...entry, quote: null })
  }
  clearSent(pending.origin)
  if (pending.copied && pending.created !== null) clearSent(pending.created)
  return { ...state, drafts, pending: null }
}

function sendFailure(error: unknown): SendFailure {
  const record = error && typeof error === 'object' ? error as { code?: unknown; status?: unknown } : null
  const code = typeof record?.code === 'string' ? record.code : ''
  const status = typeof record?.status === 'number' && record.status > 0 ? `HTTP ${record.status}` : ''
  return { message: error instanceof Error ? error.message : '发送未完成，消息已保留。',
    diagnostic: [code, status].filter(Boolean).join(' · ') || null }
}

type ThreadAction = { threadId: string; title: string } & (
  { kind: 'hide' } | { kind: 'rename' | 'delete'; expectedVersion: number }
)

/** PiBot-style React/Vite application frame with a new Mikka-reference component
 * tree. Only the authenticated adapter, domain types and animated avatar are shared. */
export function RailBottom({ children }: { children: React.ReactNode }) {
  return <div className="ln-rail-bottom">{children}</div>
}

/** Submit exactly one pending approval, then refresh the room. Only an applied/accepted
 * receipt returns past the shared resolver; rejected/missing/unknown receipts throw first. */
export async function resolveApprovalAndRefresh(input: {
  snapshot: { thread: { id: string }; approvals: readonly ActionApprovalView[] } | null
  approvalId: string
  optionId: string
  port: RoomPort
  refresh(): Promise<unknown>
}): Promise<StoredCommandResult | null> {
  const approval = input.snapshot?.approvals.find(item =>
    item.id === input.approvalId && item.status === 'pending')
  if (!input.snapshot || !approval || !approval.options.some(option => option.optionId === input.optionId)) return null
  const result = await resolveRoomPermission(input.port, {
    threadId: input.snapshot.thread.id, approval, optionId: input.optionId
  })
  await input.refresh()
  return result
}

export async function resolveBatchApprovals(
  selectedThreadId: string,
  approvals: readonly ActionApprovalView[],
  picked: readonly { approvalId: string; optionId: string }[],
  direction: 'approve' | 'reject',
  client: Pick<BusinessEnvironment['client'], 'resolveApprovalsBatch' | 'request'>,
  port: RoomPort,
  grantId?: string
): Promise<void> {
  if (!selectedThreadId || !picked.length) return
  if (picked.length > 64) throw new Error('单批最多处理 64 项。')
  const decisions = picked.map(d => {
    const a = approvals.find(item => item.id === d.approvalId)
    const expected = a ? (direction === 'approve' ? batchApproveOption(a) : batchDenyOption(a)) : undefined
    return a && Number.isSafeInteger(a.version) && a.version > 0 && expected?.optionId === d.optionId
      ? { ...d, expectedVersion: a.version }
      : null
  })
  if (new Set(picked.map(d => d.approvalId)).size !== picked.length || !decisions.every((d): d is NonNullable<typeof d> => d !== null)) {
    throw new Error('所选审批已更改。请重新核对。')
  }
  const expectedStatus = direction === 'approve' ? 'approved' : 'denied'
  const verb = direction === 'approve' ? '同意' : '拒绝'
  let result: ResolveApprovalsBatchResult
  const input = { threadId: selectedThreadId, decisions, ...(grantId ? { grantId } : {}) }
  try {
    result = !grantId && client.resolveApprovalsBatch
      ? await client.resolveApprovalsBatch(input)
      : await client.request<ResolveApprovalsBatchResult>('action.approval.resolve_batch', input)
  } catch (e) {
    const code = typeof e === 'object' && e !== null && 'code' in e ? e.code : undefined
    if (grantId) throw e // Never fall back to a resolver that cannot verify this pass.
    if (code !== -32601 && code !== 'method_not_found' && code !== 'METHOD_NOT_FOUND') throw e
    result = { resolved: [], failed: [] }
    for (const d of decisions) {
      const approval = approvals.find(a => a.id === d.approvalId)!
      try {
        const receipt = await resolveRoomPermission(port, { threadId: selectedThreadId, approval, optionId: d.optionId })
        if (receipt.status !== 'applied' || receipt.payload.approvalId !== approval.id || receipt.payload.optionId !== d.optionId || receipt.payload.decision !== expectedStatus) {
          throw new Error(`未收到这项${verb}的最终回执，请刷新核对。`)
        }
        result.resolved.push({ approvalId: d.approvalId, status: expectedStatus })
      } catch (cause) {
        result.failed.push({ approvalId: d.approvalId, error: cause instanceof Error ? cause.message : '结果未知' })
        break
      }
    }
  }
  if (!Array.isArray(result?.resolved) || !Array.isArray(result?.failed)) {
    throw new Error('未收到完整的审批回执。请刷新后核对，不会自动重发。')
  }
  const wanted = new Set(decisions.map(d => d.approvalId))
  const receipts = new Set<string>()
  for (const row of [...result.resolved, ...result.failed]) {
    if (!wanted.has(row.approvalId) || receipts.has(row.approvalId)) {
      throw new Error('审批回执与本批请求不符。请刷新后核对。')
    }
    receipts.add(row.approvalId)
  }
  const settled = result.resolved.filter(d => d.status === expectedStatus).length
  const unresolved = wanted.size - settled - result.failed.length
  if (result.failed.length || unresolved) {
    throw new Error(`已${verb} ${settled} 项；` + (result.failed.length ? '未成功：' + result.failed.map(f => f.approvalId + ': ' + f.error).join('；') + '。' : '') + (unresolved ? unresolved + ' 项未获确认。' : ''))
  }
}

/** Only Core derives the kind from the issuing card. This explicit null opts into all targets of that kind in this conversation. */
export async function grantPendingApproval(threadId: string, approvals: readonly ActionApprovalView[], approval: ActionApprovalView,
  scope: GrantScope, client: Pick<BusinessEnvironment['client'], 'resolveApprovalsBatch' | 'request'>, port: RoomPort): Promise<void> {
  const picked = decisionsForApprovals(approvals, 'approve', approval.actionKind)
  if (!threadId || !approvals.includes(approval) || !picked.some(d => d.approvalId === approval.id)) return
  const clickedRows = approvals.filter(a => a.actionKind === approval.actionKind).map(a => ({ ...a, options: [...a.options] }))
  const { grant } = await client.request<{ grant: ApprovalGrant }>('action.grants.add', {
    threadId, approvalId: approval.id, expectedVersion: approval.version, scope, target: null
  })
  if (!grant?.id || grant.threadId !== threadId || grant.actionKind !== approval.actionKind || grant.scope !== scope ||
      grant.target !== null) throw new Error('通行证回执与请求不符。请刷新后核对。')
  // Core checks the live pass and deny rules again for each item in the frozen batch.
  try {
    for (let i = 0; i < picked.length; i += 64)
      await resolveBatchApprovals(threadId, clickedRows, picked.slice(i, i + 64), 'approve', client, port, grant.id)
  } catch (e) { throw new Error('通行证已创建；本批审批请核对。' + (e instanceof Error ? e.message : '')) }
}

export function LoomApp({ environment, onLogout, initialSettingsSection = null, onSettingsSectionChange }: Props) {
  const t = useUiText()
  const interfaceLanguage = useInterfaceLanguage()
  const railLabel = (chinese: string, english: string) => interfaceLanguage === 'en' ? english : chinese
  const data = useLoomData(environment)
  const shellUpdates = useAppUpdates(updateApiForShell(environment))
  const piQuestions = usePiQuestions(environment.client)
  const [modelCatalogEpoch, setModelCatalogEpoch] = useState(0)
  const [runtimeCatalog, setRuntimeCatalog] = useState<{ client: BusinessEnvironment['client']; value: RuntimeSetupRead } | null>(null)
  const [modelReceipts, setModelReceipts] = useState<{ client: BusinessEnvironment['client']; rows: Map<string, { version: number; runtime: MemberRuntimeConfiguration }> } | null>(null)
  const runtimeAgents = useMemo(() => {
    if (modelReceipts?.client !== environment.client) return data.agents
    return data.agents.map(agent => {
      const receipt = modelReceipts.rows.get(agent.agentId)
      return receipt && receipt.version > agent.version ? { ...agent, version: receipt.version, runtimeConfiguration: receipt.runtime } : agent
    })
  }, [data.agents, environment.client, modelReceipts])
  const onRuntimeSaved: RuntimeSaved = async (agentId, runtime, version) => {
    const client = environment.client
    setModelReceipts(prev => {
      const rows = new Map(prev?.client === client ? prev.rows : [])
      if ((rows.get(agentId)?.version ?? -1) < version) rows.set(agentId, { version, runtime })
      return { client, rows }
    })
    await data.refresh()
  }
  const [hasMcpConnection, setHasMcpConnection] = useState(false)
  const [boardOpen,setBoardOpen] = useState(false)
  const [pendingOpen,setPendingOpen] = useState(false)
  const [pendingCount,setPendingCount] = useState(0)
  useEffect(()=>{
    const count=()=>{
      try{setPendingCount(Array.from(new Set(data.conversations.flatMap(c=>c.threadId?[c.threadId]:[]))).reduce((n,id)=>n+readOutbox(id).filter(r=>r.state!=='accepted').length,0))}
      catch{setPendingCount(0)}
    }
    count();window.addEventListener('loom-outbox-changed',count)
    return()=>window.removeEventListener('loom-outbox-changed',count)
  },[data.conversations])

  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 800)
  const [inspectorOpen, setInspectorOpen] = useState(() => window.innerWidth > 800)
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 520px)')
    const collapseForNarrow = () => { if (narrow.matches) setInspectorOpen(false) }
    collapseForNarrow()
    narrow.addEventListener('change', collapseForNarrow)
    return () => narrow.removeEventListener('change', collapseForNarrow)
  }, [])
  const [expanded, setExpanded] = useState(false)
  const frameRef = useRef<HTMLElement>(null)
  const [panelWidths, setPanelWidths] = useState<PanelWidths>(() => {
    try { return { sidebar: storedPanelWidth(localStorage.getItem('loom.panel.sidebar'),264,'sidebar'), inspector: storedPanelWidth(localStorage.getItem('loom.panel.inspector'),470,'inspector') } }
    catch { return { sidebar:264, inspector:470 } }
  })
  const resizePanel = (side: PanelSide, value: number) => {
    setPanelWidths(current => ({ ...current, [side]: value }))
    try { localStorage.setItem('loom.panel.' + side, String(value)) } catch { /* Ephemeral if storage is blocked. */ }
  }
  // RDP/UU virtual monitors can change dimensions during a session. Observe
  // the actual browser frame, never assume the Windows monitor identity or DPI.
  useLayoutEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    const fit = () => {
      if (frame.classList.contains('ln-is-resizing')) return
      const overlay = window.innerWidth <= 800 || (!expanded && inspectorOpen && inspectorNeedsOverlay(frame.clientWidth,panelWidths,sidebarOpen))
      frame.toggleAttribute('data-inspector-overlay',overlay)
      const sizes = fittedPanelWidths(frame.clientWidth,panelWidths,sidebarOpen,inspectorOpen && !overlay)
      frame.style.setProperty('--ln-sidebar-width',String(sizes.sidebar)+'px')
      frame.style.setProperty('--ln-inspector-width',String(overlay ? (expanded ? frame.clientWidth : panelWidths.inspector) : sizes.inspector)+'px')
    }
    fit()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fit) : null
    observer?.observe(frame)
    window.addEventListener('resize',fit)
    return () => { observer?.disconnect();window.removeEventListener('resize',fit) }
  },[panelWidths,sidebarOpen,inspectorOpen,expanded])
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>(() => { try { return modeFor(readPanelPreference(sessionStorage.getItem('loom.workspace.panel'))) } catch { return 'work' } })
  const [tab, setTab] = useState<InspectorTab>('details')
  const [theme, setTheme] = useState<'day' | 'night'>(() => sessionStorage.getItem('loom.native.theme') === 'night' ? 'night' : 'day')
  const [modal, setModal] = useState<'search' | 'history' | null>(null)
  const [newRoom, setNewRoom] = useState(false)
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId | null>(initialSettingsSection)
  // Re-read the passive catalogue when leaving settings (probe/provider changes), not for every draft or render.
  const showChatCatalog = !settingsSection
  useEffect(() => {
    if (!showChatCatalog) return
    let active = true
    const client = environment.client
    void readRuntimeSetup(client).then(value => { if (active) setRuntimeCatalog({ client, value }) })
    return () => { active = false }
  }, [environment.client, showChatCatalog, modelCatalogEpoch])
  // 定时任务 is a first-class page beside conversations; it never becomes a thread entry.
  const [automationsOpen, setAutomationsOpen] = useState(false)
  const [canvasOpen, setCanvasOpen] = useState(false)
  const [automationDirty, setAutomationDirty] = useState(false)
  const [pendingAutomationLeave, setPendingAutomationLeave] = useState<(() => void) | null>(null)
  const openAutomations = () => leaveSettings(() => safeInspectorAction(() => {
    setSettingsSection(null); setCapabilityDirty(false); setCanvasOpen(false); setAutomationsOpen(true)
  }))
  // The page's unsaved edits guard the same navigations the settings page does.
  const leaveAutomations = (action: () => void) => { if (automationsOpen && automationDirty) setPendingAutomationLeave(() => action); else action() }
  // Canvas is a page beside conversations, never a dialog over a dirty settings or automation draft.
  const openCanvas = () => leaveSettings(() => safeInspectorAction(() => {
    setSettingsSection(null); setCapabilityDirty(false)
    leaveAutomations(() => { setAutomationsOpen(false); setAutomationDirty(false); setCanvasOpen(true); setExpanded(false) })
  }))
  useEffect(() => {
    let alive = true
    void readMcpConnections(environment.client).then(read => {
      if (alive && read.status === 'ready') setHasMcpConnection(read.connections.length > 0)
    })
    return () => { alive = false }
  }, [environment.client, settingsSection])
  // Same guard as the inspector (`safeInspectorAction`): unsaved capability edits ask before the settings page covers them.
  const openSettings = (id?: SettingsSectionId) => leaveAutomations(() => safeInspectorAction(() => { setAutomationDirty(false); setAutomationsOpen(false); setCapabilityDirty(false); setCanvasOpen(false); setSettingsSection(id ?? readStoredSettingsSection(typeof localStorage === 'undefined' ? null : localStorage)) }))
  // The page owns the section; the Web entry mirrors it into `?section=` and clears it again.
  useEffect(() => { onSettingsSectionChange?.(settingsSection) }, [settingsSection, onSettingsSectionChange])
  const [runSurfaceOpen, setRunSurfaceOpen] = useState(false)
  const runSurfaceOpener = useRef<HTMLElement | null>(null)
  const [roomInitialWorkspace,setRoomInitialWorkspace] = useState<WorkspaceSelection|null>(null)
  const [roomMode, setRoomMode] = useState<'assistant' | 'group' | 'work'>('group')
  // 两个 ＋ 分工：左侧 rail 那个新建助手（对话框的「新建助手」页），
  // 会话列表头那个新建群聊；共用一个弹窗，只换 mode。没有第三个入口。
  const beginAssistant = () => { setRoomInitialWorkspace(null);setRoomMode('assistant'); setNewRoom(true) }
  const beginConversation = () => { setRoomInitialWorkspace(null);setRoomMode('group'); setNewRoom(true) }
  const beginWork = () => { setRoomInitialWorkspace(null);setRoomMode('work'); setNewRoom(true) }
  const beginWorkIn = (root:WorkspaceSelection) => {setRoomInitialWorkspace(root);setRoomMode('work');setNewRoom(true)}
  const [membersThreadId, setMembersThreadId] = useState<string | null>(null)
  const membersOpen = membersThreadId !== null && membersThreadId === data.snapshot?.thread.id
  useEffect(() => {
    if (membersThreadId && !membersOpen && !data.loading) setMembersThreadId(null)
  }, [membersThreadId, membersOpen, data.loading])
  const [threadAction, setThreadAction] = useState<ThreadAction | null>(null)
  const [threadBusy, setThreadBusy] = useState(false)
  const [threadError, setThreadError] = useState('')
  const [renameTitle, setRenameTitle] = useState('')
  const renameInput = useRef<HTMLInputElement>(null)
  const actionTicket = useRef(0)
  const [studioOpen, setStudioOpen] = useState(false)
  const [studioAgent, setStudioAgent] = useState<string | undefined>()
  const [studioCreate, setStudioCreate] = useState(false)
  const studioRestoreFocus = useRef<HTMLElement | null>(null)
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [visitedPanels,setVisitedPanels]=useState({studio:false,room:false,members:false,library:false})
  useEffect(()=>{
    setVisitedPanels(value=>{
      const next={studio:value.studio||studioOpen,room:value.room||newRoom,
        members:value.members||membersOpen,library:value.library||libraryOpen}
      return Object.keys(next).every(key=>next[key as keyof typeof next]===value[key as keyof typeof next]) ? value : next
    })
  },[studioOpen,newRoom,membersOpen,libraryOpen])

  const [dockSelection, setDockSelection] = useState<{ threadId: string | null; taskId: string | null } | null>(null)
  const [capabilityEpoch, setCapabilityEpoch] = useState(0)
  const onCapabilitiesChanged = () => { setCapabilityEpoch(value => value + 1); void data.refresh().catch(report) }
  const [capabilityDirty, setCapabilityDirty] = useState(false)
  const [pendingInspectorAction, setPendingInspectorAction] = useState<(() => void) | null>(null)
  const safeInspectorAction = (action: () => void) => { if (capabilityDirty) setPendingInspectorAction(() => action); else action() }
  const openCreatedConversation: typeof data.openConversation = (...args) => guardedSettingsTask(leaveSettings, () => { setSettingsSection(null); setCanvasOpen(false); return data.openConversation(...args) })
  const manageAssistant = (agentId?: string, create = false) => {
    const activeElement = document.activeElement
    studioRestoreFocus.current = activeElement instanceof HTMLElement ? activeElement : null
    setStudioAgent(agentId); setStudioCreate(create); setStudioOpen(true)
  }
  const closeStudio = () => {
    setStudioOpen(false)
    const target = studioRestoreFocus.current
    studioRestoreFocus.current = null
    requestAnimationFrame(() => { if (target?.isConnected) target.focus({ preventScroll: true }) })
  }
  const [query, setQuery] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
  const [artifact, setArtifact] = useState<ArtifactSelection | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [approvalBusy, setApprovalBusy] = useState(false)
  const [stoppingRunIds, setStoppingRunIds] = useState<readonly string[]>([])
  const [composer, setComposer] = useState(emptyComposer)
  const composerRef = useRef(composer)
  const sending = composer.pending !== null
  const selectionHistory = useRef<ConversationItem[]>([])
  const historyIndex = useRef(-1)
  const [, updateHistory] = useState(0)
  const active = data.conversations.find(item => item.id === data.selectedId) ?? null
  const activeTitle = active?.threadId ? formatThreadTitle({ id: active.threadId, title: active.title }, data.firstRunThreadId) : active?.title
  const selectedRunBundle = data.bundles.find(bundle => bundle.mission.missionId === active?.missionId) ?? null
  const selectedThreadId = active?.threadId && data.snapshot?.thread.id === active.threadId ? active.threadId : null
  const approvals = selectedThreadId ? data.snapshot?.approvals ?? [] : []
  const approvalLock = useRef(false)
  const [rightDetail,setRightDetail] = useState<{threadId:string;file:ChatDeliveredFile|null}|null>(null)
  const detail = selectedThreadId && rightDetail?.threadId===selectedThreadId ? rightDetail : null
  const [grantEpoch, reloadGrants] = useState(0)
  const [grantState, setGrantState] = useState<{ thread: string; client: BusinessEnvironment['client']; rows: ApprovalGrant[]; error: string | null } | null>(null)
  const reviewOpen = Boolean(inspectorOpen && detail && !detail.file)
  useEffect(() => {
    if (!selectedThreadId) return
    let current = true
    const client = environment.client, thread = selectedThreadId
    void client.request<{ grants: ApprovalGrant[] }>('action.grants.list', { threadId: thread }).then(({ grants }) => {
      if (current) setGrantState({ client, thread, rows: grants.filter(g => g.threadId === thread), error: null })
    }).catch(() => {
      if (current) setGrantState({ client, thread, rows: [], error: '通行证暂不可用。' })
    })
    return () => { current = false }
  }, [environment.client, selectedThreadId, grantEpoch, reviewOpen])
  const roomGrants = grantState?.thread === selectedThreadId && grantState?.client === environment.client ? grantState : null
  const grants = roomGrants?.rows.filter(g => g.expiresAt === null || g.expiresAt * 1000 > Date.now()) ?? []
  const showDetail = (file: ChatDeliveredFile|null) => {
    if (!selectedThreadId) return
    safeInspectorAction(() => {
      setCapabilityDirty(false)
      setRightDetail({threadId:selectedThreadId,file}); setInspectorOpen(true)
    })
  }
  const toggleReview = () => { if (inspectorOpen && detail && !detail.file) setRightDetail(null); else showDetail(null) }
  const currentArtifact = useMemo(() => artifact === null ? null : refreshArtifactSelection(artifact, data.bundles), [artifact, data.bundles])
  const activeAgent = data.agents.find(agent => agent.agentId === (active?.agentId || data.snapshot?.thread.defaultLeadAgentId)) ?? null
  // 群里叠成员头像用的是「已经读过的」成员名单：挂一行不发请求（Mikka CachedGroupAvatar，
  // `components/nav/group-avatar.tsx:44-47`）。没读过的群仍退回标题首字母。
  const [groupRosters, setGroupRosters] = useState<Record<string, readonly string[]>>({})
  useEffect(() => {
    const snapshot = data.snapshot
    if (!snapshot) return
    const ids = snapshot.members.filter(member => member.membershipStatus === 'active').map(member => member.agentId)
    setGroupRosters(current => {
      const previous = current[snapshot.thread.id]
      if (!previous && ids.length < 2) return current
      if (previous && previous.length === ids.length && previous.every((id, index) => id === ids[index])) return current
      return { ...current, [snapshot.thread.id]: ids }
    })
  }, [data.snapshot])
  const draftKey = data.selectedId || 'new'
  const draft: Draft = composer.drafts.get(draftKey) ?? { text: '', files: [] }
  const composerError = composer.errors.get(draftKey)
  const work = useMemo(() => flattenWork(data.bundles, piQuestions.questions), [data.bundles, piQuestions.questions])
  // 顶栏「等待你」计数走注意力预算（attention.ts）：只数预算内、真正需要你处理
  // 的条目——已交回结论待验收的工作、等回答的提问，以及当前会话待确认的授权
  // （运行正被它扣住，是最高分）。预算外的与纯完成通知不逐条打扰，聚合在工作
  // 面板「等待你」分组的「还有 N 项」里。renderer 只读得到选中会话的授权投影；
  // 其它会话的授权要打开会话才可见，初版不为它加跨会话请求。
  const attentionCount = summarizeAttention([
    ...attentionFactsFromWork(work),
    ...attentionFactsFromApprovals(data.snapshot?.approvals ?? [], data.snapshot?.thread.id ?? null, active?.missionId ?? data.snapshot?.thread.missionId ?? null)
  ]).count
  const report = (error: unknown) => setNotice(error instanceof Error ? error.message : String(error))
  // Leaving the settings page goes through its unsaved-changes guard (SettingsPage `guardSettingsLeave`).
  const settingsLeaveGuard = useRef<SettingsLeaveGuard | null>(null)
  const registerSettingsLeave = useRef((guard: SettingsLeaveGuard | null) => { settingsLeaveGuard.current = guard }).current
  const leaveSettings: SettingsLeaveGuard = (action, keep) => { const guard = settingsSection ? settingsLeaveGuard.current : null; if (guard) guard(action, keep); else action() }
  const select = (item: ConversationItem, remember = true, taskId: string | null = null) => leaveSettings(() => { void selectNow(item, remember, taskId) })
  const selectNow = async (item: ConversationItem, remember: boolean, taskId: string | null) => {
    setSettingsSection(null)
    setCanvasOpen(false)
    setRightDetail(null)
    setDockSelection({ threadId: item.threadId, taskId })
    if (remember && selectionHistory.current[historyIndex.current]?.id !== item.id) {
      selectionHistory.current = [...selectionHistory.current.slice(0, historyIndex.current + 1), item]
      historyIndex.current = selectionHistory.current.length - 1; updateHistory(value => value + 1)
    }
    if (window.innerWidth <= 800) setSidebarOpen(false)
    try { await data.select(item) } catch (error) { report(error) }
  }
  // Selecting any conversation is a page change: automation and inspector drafts ask first, then the settings guard runs.
  const openItem = (item: ConversationItem, remember = true, taskId: string | null = null) => leaveAutomations(() => safeInspectorAction(() => {
    setAutomationsOpen(false); setAutomationDirty(false); setCapabilityDirty(false); setCanvasOpen(false)
    select(item, remember, taskId)
  }))
  const openConversationById = (threadId: string, taskId: string | null = null) => {
    const conversation = data.conversations.find(row => row.threadId === threadId)
    if (conversation) { openItem(conversation, true, taskId); return }
    leaveSettings(() => leaveAutomations(() => safeInspectorAction(() => {
      setSettingsSection(null); setAutomationsOpen(false); setAutomationDirty(false); setCapabilityDirty(false); setCanvasOpen(false)
      setDockSelection({ threadId, taskId })
      void data.openConversation(threadId).catch(report)
    })))
  }
  const openThread = (item: ConversationItem) => openItem(item)
  const manageMembers = (item: ConversationItem) => {
    if (!item.threadId) return
    leaveAutomations(() => safeInspectorAction(() => {
      setAutomationsOpen(false); setAutomationDirty(false); setCapabilityDirty(false); setCanvasOpen(false)
      setMembersThreadId(item.threadId!)
      if (item.threadId !== data.snapshot?.thread.id) select(item)
      else if (window.innerWidth <= 800) setSidebarOpen(false)
    }))
  }
  const showMembers = () => { if (active?.threadId) setMembersThreadId(active.threadId) }
  const prepareThreadAction = async (kind: ThreadAction['kind'], item: ConversationItem) => {
    const { threadId } = item
    if (!threadId) return
    const ticket = ++actionTicket.current
    setThreadError('')
    if (kind === 'hide') {
      setThreadAction({ kind, threadId, title: item.title })
      return
    }
    try {
      // 会话行没有版本号。只在选中操作时读取目标，不切换当前会话，也不借用其它会话的版本。
      const thread = data.snapshot?.thread.id === threadId
        ? data.snapshot.thread : (await readThreadSnapshot(environment.client, threadId)).thread
      if (ticket !== actionTicket.current) return
      setRenameTitle(thread.title)
      setThreadAction({ kind, threadId, title: thread.title, expectedVersion: thread.version })
    } catch (error) { if (ticket === actionTicket.current) report(error) }
  }
  const deleteConversation = async (threadId: string, expectedVersion: number) => {
    await data.deleteThread(threadId, expectedVersion)
    setDockSelection(previous => previous?.threadId === threadId ? null : previous)
    updateComposer({ type: 'dismiss', key: threadId })
    // 前进、后退不能重新打开已删对话。
    const history = selectionHistory.current
    historyIndex.current -= history.slice(0, historyIndex.current + 1).filter(item => item.threadId === threadId).length
    selectionHistory.current = history.filter(item => item.threadId !== threadId)
    updateHistory(value => value + 1)
  }
  const newTitle = normalizeRoomName(renameTitle)
  const submitThreadAction = async () => {
    if (!threadAction || threadBusy) return
    const { threadId } = threadAction
    setThreadBusy(true); setThreadError('')
    try {
      if (threadAction.kind === 'hide') await data.setHidden(threadId, true)
      else if (threadAction.kind === 'delete') await deleteConversation(threadId, threadAction.expectedVersion)
      else if (newTitle) await data.renameThread(threadId, newTitle, threadAction.expectedVersion)
      setThreadAction(null)
    } catch (error) { setThreadError(error instanceof Error ? error.message : String(error)) }
    finally { setThreadBusy(false) }
  }
  const closeThreadAction = () => { if (!threadBusy) setThreadAction(null) }
  const navigate = (direction: number) => {
    const next = historyIndex.current + direction
    const item = selectionHistory.current[next]
    if (item) { historyIndex.current = next; updateHistory(value => value + 1); openItem(item, false) }
  }
  const saveEditorText = (key: string, text: string) => {
    try {
      environment.client.editingRecovery?.set(`loom-native-compose:${key}`, text)
      sessionStorage.setItem(`loom.native.compose:${key}`, text)
    } catch { /* Text remains in the controlled composer when storage is unavailable. */ }
  }
  const updateComposer = (event: ComposerEvent) => {
    // Keep one synchronous cursor for edits, async receipts and recovery writes. A
    // React state updater may be replayed, so it must not write to persistent storage.
    const previous = composerRef.current
    const next = transitionComposer(previous, event)
    if (next === previous) return
    composerRef.current = next
    setComposer(next)
    if (event.type !== 'hydrate' && next.drafts !== previous.drafts) {
      for (const [key, entry] of next.drafts) {
        if (entry.text !== previous.drafts.get(key)?.text) saveEditorText(key, entry.text)
      }
    }
  }
  const hydrateDraft = (key: string) => {
    if (composerRef.current.drafts.has(key)) return
    try {
      const recovered = environment.client.editingRecovery?.get(`loom-native-compose:${key}`)
        ?? sessionStorage.getItem(`loom.native.compose:${key}`)
      if (typeof recovered === 'string') updateComposer({ type: 'hydrate', key, text: recovered })
    } catch { /* Refused browser storage must not block editing. */ }
  }
  useEffect(() => { hydrateDraft(draftKey) }, [draftKey, environment.client])
  const patchDraft = (patch: Partial<Draft>) => updateComposer({ type: 'edit', key: draftKey, patch })
  const submit = async (key: string, submitted: Draft, recipients?: SendRecipients, consume = true) => {
    if (composerRef.current.pending) return false
    updateComposer({ type: 'submit', key, draft: submitted, consume })
    try {
      await data.send(withQuote(submitted.text, submitted.quote), submitted.files, recipients, threadId => {
        hydrateDraft(threadId)
        updateComposer({ type: 'created', threadId })
      })
      updateComposer({ type: 'resolve' })
      return true
    } catch (error) {
      updateComposer({ type: 'reject', failure: sendFailure(error) })
      return false
    }
  }
  const send = (recipients?: SendRecipients) => { void submit(draftKey, draft, recipients) }
  /** 失败块里的「重试」：把上一条用户消息再发一次（Mikka 失败块同样是重新发起这一轮，不是只换个按钮）。
   *  输入框里的草稿不属于这次重试，因此不清空。 */
  /** 重试的收件人从**当前**这条正文与**当前**成员名册重算：不带跨线程 ref，刷新/切会话都不会拿别的群收件人。 */
  const retryRecipients = (body: string): SendRecipients | undefined => {
    const snapshot = data.snapshot
    if (!snapshot) return undefined
    const active = new Set(snapshot.members.filter(member => member.membershipStatus === 'active').map(member => member.agentId))
    // 路由用保存的 displayName（与 ConversationView 的 rawActiveMembers / storageName 一致），不用本地化显示名。
    const roster = data.agents.filter(agent => active.has(agent.agentId)).map(agent => ({ agentId: agent.agentId, displayName: agent.displayName }))
    return roster.length > 1 ? composerRecipients(body, roster) : undefined
  }
  const retryLastRun = () => {
    if (sending) return
    const last = data.snapshot?.messages.filter(message => (message.authorType === 'user' || message.authorType === 'external_principal') && !message.withdrawn).at(-1)
    if (!last?.body.trim()) return
    const notice = '【重试】先检查已有成果，不重复外部操作。'
    const text = last.body.startsWith(notice) ? last.body : `${notice}\n\n${last.body}`
    void submit(draftKey, { text, files: [] }, retryRecipients(last.body), false)
  }
  // An OpenUI card's button continues the conversation with its own words instead of the composer's draft.
  const sendPrompt = async (text: string) => {
    if (!text.trim()) return false
    return submit(draftKey, { text, files: [] }, undefined, false)
  }
  const openWork = (mode: InspectorMode = 'work', item?: WorkItem) => leaveSettings(() => safeInspectorAction(() => { setSettingsSection(null)
    leaveAutomations(() => {
      setAutomationsOpen(false); setCanvasOpen(false); setCapabilityDirty(false); setRightDetail(null); setInspectorMode(mode); setInspectorOpen(true); setExpanded(false)
      if (!item) return
      const conversation = data.conversations.find(row => row.threadId === item.mission.threadId)
      if (conversation) void selectNow(conversation, true, item.task.taskId)
      else {
        setDockSelection({ threadId: item.mission.threadId, taskId: item.task.taskId })
        void data.openConversation(item.mission.threadId).catch(report)
      }
    })
  }))

  // The shortcut listener outlives any single render; read the live settings
  // entry so `Cmd/Ctrl+,` cannot reopen with a stale settings/draft closure.
  const openSettingsRef = useRef(openSettings)
  openSettingsRef.current = openSettings
  useEffect(() => {
    document.title = 'LOOM'
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); setQuery(''); setModal('search') }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'b') { event.preventDefault(); setSidebarOpen(value => !value) }
      if ((event.metaKey || event.ctrlKey) && event.key === ',') { event.preventDefault(); openSettingsRef.current() }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])
  useEffect(() => { sessionStorage.setItem('loom.native.theme', theme) }, [theme])
  useEffect(() => { try { sessionStorage.setItem('loom.workspace.panel', panelFor(inspectorMode, tab)) } catch { /* View remains usable without storage. */ } }, [inspectorMode, tab])
  const openAttachment = async (messageId: string, attachmentId: string) => {
    if (!data.snapshot) return
    const locator = { owner: 'message' as const, threadId: data.snapshot.thread.id, messageId, attachmentRefId: attachmentId }
    try {
      if (environment.client.attachments.kind === 'download') await environment.client.attachments.download(locator)
      else await environment.client.attachments.open(locator)
    } catch (error) { report(error) }
  }
  /** A sent attachment's picture, read back through the same Core composer-attachment preview the composer uses. */
  const previewAttachment = async (locator: LocalAttachmentOwnerLocator) => {
    const result = await environment.client.composerAttachments.preview(locator)
    return result.preview
  }
  const resolveApproval = async (approvalId: string, optionId: string) => {
    const snapshot = data.snapshot
    const approval = snapshot?.approvals.find(item => item.id === approvalId && item.status === 'pending')
    if (!snapshot || selectedThreadId!==snapshot.thread.id || !approval || approvalLock.current || approvalBusy || !approval.options.some(option => option.optionId === optionId)) return
    approvalLock.current=true; setApprovalBusy(true)
    try {
      // The shared resolver validates the pending option and Core version, and treats a
      // missing/unknown receipt as uncertainty: only applied/accepted refreshes the room.
      await resolveApprovalAndRefresh({ snapshot, approvalId, optionId, port: roomPort(environment), refresh: data.refresh })
    } catch (error) { report(error) } finally { approvalLock.current=false; setApprovalBusy(false) }
  }
  const withApprovalLock = async (work: () => Promise<void>) => {
    if (!selectedThreadId || approvalLock.current) return
    approvalLock.current = true; setApprovalBusy(true)
    try { await work() } catch (error) { report(error) }
    finally {
      try { await data.refresh() } catch (error) { report(error) }
      approvalLock.current = false; setApprovalBusy(false)
    }
  }
  const decidePending = (direction: BatchDirection, actionKind?: string) => {
    if (!selectedThreadId) return
    const picked = decisionsForApprovals(approvals, direction, actionKind)
    if (!picked.length) return
    return withApprovalLock(async () => {
      // Freeze the clicked set; arrivals during a batch are never swept in.
      for (let i = 0; i < picked.length; i += 64)
        await resolveBatchApprovals(selectedThreadId, approvals, picked.slice(i, i + 64), direction, environment.client, roomPort(environment))
    })
  }
  const addGrant = (approval: ActionApprovalView, scope: GrantScope) => {
    if (!selectedThreadId || !roomGrants || roomGrants.error) return
    return withApprovalLock(async () => {
      try { await grantPendingApproval(selectedThreadId, approvals, approval, scope, environment.client, roomPort(environment)) }
      finally { reloadGrants(v => v + 1) }
    })
  }
  const revokeGrant = (grant: ApprovalGrant) => {
    if (!selectedThreadId || grant.threadId !== selectedThreadId || !grants.some(g => g.id === grant.id)) return
    return withApprovalLock(async () => {
      try {
        const result = await environment.client.request<{ revoked: boolean }>('action.grants.revoke', { threadId: selectedThreadId, grantId: grant.id })
        if (result?.revoked !== true) throw new Error('未确认撤销，请刷新后核对。')
      } finally { reloadGrants(v => v + 1) }
    })
  }
  const stopRun = async (run: AgentRunView) => {
    const snapshot = data.snapshot
    if (!snapshot || stoppingRunIds.includes(run.id) || run.cancelRequestedAt !== null) return
    setStoppingRunIds(current => [...current, run.id])
    try {
      const result = await environment.client.request<StoredCommandResult>('agentRuns.cancel', {
        commandId: crypto.randomUUID(),
        command: { threadId: snapshot.thread.id, agentRunId: run.id, expectedVersion: run.version }
      })
      if (result.status === 'rejected') throw new Error(result.code || '停止未被接受，请刷新后重试。')
      await data.refresh()
    } catch (error) {
      report(error)
    } finally {
      setStoppingRunIds(current => current.filter(id => id !== run.id))
    }
  }
  const inspectorAgents = useMemo(() => data.agents.map(displayAgentCopy), [data.agents, interfaceLanguage])
  const searchResults = useMemo(() => modal !== 'search' ? null : searchWorkspace(
    query,
    data.conversations.map(item => item.threadId ? { ...item, title: formatThreadTitle({ id: item.threadId, title: item.title }, data.firstRunThreadId) } : item),
    data.agents.map(displayAgentCopy),
    data.bundles
  ), [modal, query, data.conversations, data.agents, data.bundles, data.firstRunThreadId, interfaceLanguage])
  const openTaskCitation = (taskId: string) => {
    const item = flattenWork(data.bundles).find(row => row.task.taskId === taskId)
    if (item) openWork('work', item)
  }
  const openRunSurface = () => {
    runSurfaceOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setRunSurfaceOpen(true)
    // Re-read the work bundle: the Lead may have written a plan without changing the Mission shell.
    void data.refresh().catch(report)
  }
  const openDestination = (destination: WorkspaceDestination) => {
    if (destination.kind === 'settings') {
      if (destination.id !== settingsSection) leaveSettings(() => openSettings(destination.id))
      return
    }
    switch (destination.id) {
      case 'threads': return leaveSettings(() => leaveAutomations(() => safeInspectorAction(() => {
        setSettingsSection(null); setAutomationsOpen(false); setCanvasOpen(false); setExpanded(false); setSidebarOpen(true)
      })))
      case 'automations': return openAutomations()
      case 'canvas': return openCanvas()
      case 'work': return openWork()
      // These surfaces overlay the current page; opening them leaves its drafts mounted.
      case 'board': return setBoardOpen(true)
      case 'runs': return openRunSurface()
      case 'assistants': return manageAssistant(activeAgent?.agentId)
    }
  }
  const surfaceLoading = <span role="status" className="ln-loading">{t('正在加载…')}</span>
  const shortcutKey = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
  return <SharePortProvider port={environment.shares ?? null} theme={theme}><div className={`ln-app ${expanded && inspectorOpen ? 'ln-inspector-expanded' : ''}`} data-theme={theme} data-loom-frontend="native-v2">
    <BotBoard open={boardOpen} agents={data.agents} conversations={data.conversations} missions={data.missions} bundles={data.bundles} error={data.error} refresh={data.refresh} theme={theme} onClose={()=>setBoardOpen(false)} onCreate={()=>{setBoardOpen(false);manageAssistant(undefined,true)}} onDetails={row=>{setBoardOpen(false);manageAssistant(row.key,false)}} onOpen={card=>{
      // 协作面板只读：跳到工作项所在的群与任务；candidateId 只喂看板本地「已看」标记，不在这里写状态。
      setBoardOpen(false)
      if(card.threadId) openConversationById(card.threadId, card.taskId)
    }}/>
    <PendingInbox open={pendingOpen} client={environment.client} threadIds={Array.from(new Set(data.conversations.flatMap(c=>c.threadId?[c.threadId]:[])))} theme={theme} onClose={()=>setPendingOpen(false)}/>
    <header className="ln-topbar" aria-label="LOOM 窗口栏">
      <div className="ln-window-left"><div className="ln-traffic-lights" aria-hidden="true"><i/><i/><i/></div><IconButton icon="left" label={t('后退')} disabled={historyIndex.current <= 0} onClick={() => navigate(-1)}/><IconButton icon="right" label={t('前进')} disabled={historyIndex.current >= selectionHistory.current.length - 1} onClick={() => navigate(1)}/></div>
      <button type="button" className="ln-search-trigger" onClick={() => { setQuery(''); setModal('search') }}><Icon name="search" size={14}/><span>{t('搜索工作空间')}</span><kbd>{shortcutKey} K</kbd></button>
      <div className="ln-window-actions"><button className="ln-top-work" type="button" title={t('等待你处理的工作')} aria-label={t('等待你处理的工作')} onClick={() => openWork()}><Icon name="chat" size={15}/>{attentionCount > 0 && <span>{attentionCount}</span>}</button></div>
    </header>
    <div className="ln-window-body"><nav className="ln-rail" aria-label="主要页面">
      {/* rail 的 ＋ 只开「新建助手」；会话列表头的 ＋ 才是新建群聊。 */}
      <IconButton icon="plus" label={t('新建')} onClick={beginAssistant}/>
      <IconButton icon="home" label={railLabel('对话','Threads')} active={!studioOpen && !settingsSection && !automationsOpen && !canvasOpen} onClick={() => leaveSettings(() => { setSettingsSection(null); leaveAutomations(() => { setAutomationsOpen(false); setCanvasOpen(false); setExpanded(false); setSidebarOpen(true); if (!active) beginConversation() }) })}/>
      <IconButton icon="people" label={t('管理助手')} active={studioOpen} onClick={() => manageAssistant(activeAgent?.agentId)}/>
      <IconButton icon="dashboard" label={t('协作面板')} active={boardOpen} onClick={() => setBoardOpen(true)}/>
      <IconButton icon="branch" label={t('运行与成果')} active={runSurfaceOpen} onClick={openRunSurface}/>
      <IconButton icon="canvas" label={t('无限画布')} active={canvasOpen} onClick={openCanvas}/>
      <IconButton icon="files" label={railLabel('工作目录','Workspace folders')} active={settingsSection === 'workspace'} onClick={() => leaveSettings(() => openSettings('workspace'))}/>
      <RailBottom>{pendingCount>0&&<><IconButton icon="inbox" label={t('待发送')} active={pendingOpen} onClick={() => setPendingOpen(true)}/><small aria-label={t('待发送 {0} 条', pendingCount)}>{pendingCount}</small></>}{environment.admin && <IconButton icon="lock" label={t('用户与权限')} active={settingsSection === 'users'} onClick={() => leaveSettings(() => openSettings('users'))}/>}<UpdateRailBadge snapshot={shellUpdates.snapshot} onOpen={() => leaveSettings(() => openSettings('about'))}/><ProfileMenu theme={theme} shortcutKey={shortcutKey} cloudUser={environment.cloudPeople?.current ?? null} onSettings={() => openSettings()} onHistory={() => setModal('history')} onLogout={onLogout}/></RailBottom>
    </nav>
      <section ref={frameRef} className="ln-frame" aria-label={t('LOOM 工作空间')}>
        {settingsSection ? <Suspense fallback={surfaceLoading}><SettingsPage section={settingsSection} onLeaveGuard={registerSettingsLeave} onSection={setSettingsSection} environment={environment} agents={data.agents} theme={theme} onTheme={setTheme} threadId={active?.threadId ?? undefined} onLogout={onLogout} onRefreshWorkspace={() => { void data.refresh().catch(report) }} onManageAssistants={() => manageAssistant(activeAgent?.agentId)} onStartWorkspace={root => { setSettingsSection(null); beginWorkIn(root) }} onChanged={onCapabilitiesChanged}/></Suspense>
        : canvasOpen ? <Suspense fallback={surfaceLoading}><InfiniteCanvasWorkspace environment={environment} theme={theme}/></Suspense>
        : <>{sidebarOpen && <Sidebar firstRunThreadId={data.firstRunThreadId} agents={data.agents} items={data.conversations} selectedId={data.selectedId} loading={data.loading} groupRosters={groupRosters} hidden={data.hidden} onRestoreHidden={threadId => { void data.setHidden(threadId, false) }} onSelect={openThread} onCreate={() => leaveAutomations(beginConversation)} onCollapse={() => setSidebarOpen(false)} onEditAssistant={manageAssistant}
          theme={theme} onManageMembers={manageMembers} onReorder={data.reorderConversations}
          onRenameConversation={item => void prepareThreadAction('rename', item)}
          onHideConversation={item => void prepareThreadAction('hide', item)}
          onDeleteConversation={item => void prepareThreadAction('delete', item)}
          automationsOpen={automationsOpen} onOpenAutomations={openAutomations}/>}{sidebarOpen && <PanelResizeHandle side="sidebar" frame={frameRef} widths={panelWidths} sidebarOpen={sidebarOpen} inspectorOpen={inspectorOpen} onResize={resizePanel}/> }
        {!automationsOpen && <SetupChecklist agents={data.agents} hasWorkspaceDefault={typeof localStorage !== 'undefined' && readWorkspaceDefault(localStorage) !== null} hasMcpConnection={hasMcpConnection} onOpenSettings={openSettings} onCreateAssistant={() => manageAssistant(undefined, true)}/>}
        {automationsOpen ? <Suspense fallback={surfaceLoading}><AutomationWorkspace theme={theme} environment={environment} agents={data.agents} onDirtyChange={setAutomationDirty} onOpenThread={id => openConversationById(id)}/></Suspense> : <>
        <ConversationView reviewExpanded={Boolean(inspectorOpen && detail && !detail.file)} onToggleReview={toggleReview} onBatchApprove={()=>void decidePending('approve')} onBatchReject={()=>void decidePending('reject')} onOpenDelivery={showDetail} client={environment.client} runtimeCatalog={runtimeCatalog?.client === environment.client ? runtimeCatalog.value : null} onModelCatalogRetry={() => setModelCatalogEpoch(value => value + 1)} onRuntimeSaved={onRuntimeSaved} onCapabilitiesChanged={onCapabilitiesChanged} firstRunThreadId={data.firstRunThreadId} item={active} agents={runtimeAgents} snapshot={data.snapshot} bundles={data.bundles} loading={data.loading} sending={sending} draft={draft.text} files={draft.files} quote={draft.quote ?? null} onRemoveQuote={() => patchDraft({ quote: null })} error={composerError?.message ?? piQuestions.error} errorDiagnostic={composerError?.diagnostic ?? null} questions={piQuestions.questions} onAnswerQuestion={piQuestions.answer} onDraft={text => patchDraft({ text })} onFiles={files => patchDraft({ files })} onSend={recipients => { void send(recipients) }} onPrompt={sendPrompt} onRetryRun={retryLastRun} onStopRun={run => { void stopRun(run) }} stoppingRunIds={stoppingRunIds} onConfigureRuntime={() => manageAssistant(activeAgent?.agentId)} onOpenRuntimeSetup={() => openSettings('runtime')} onProfile={() => manageAssistant(activeAgent?.agentId)} onWorkspaceManager={() => openSettings('workspace')} theme={theme} onEditAssistant={manageAssistant} onManageMembers={showMembers} onArtifact={setArtifact} onShowSidebar={() => setSidebarOpen(true)} sidebarHidden={!sidebarOpen} onShowWork={() => openWork()} inspectorHidden={!inspectorOpen} onAttachment={(messageId,attachmentId) => { void openAttachment(messageId,attachmentId) }} onPreviewAttachment={previewAttachment} approvalBusy={approvalBusy} onResolveApproval={(approvalId,optionId) => { void resolveApproval(approvalId,optionId) }} onOpenTaskCitation={openTaskCitation} computerAgents={environment.workbench?.computer.agents ?? null}/>
        {inspectorOpen && <PanelResizeHandle side="inspector" frame={frameRef} widths={panelWidths} sidebarOpen={sidebarOpen} inspectorOpen={inspectorOpen} onResize={resizePanel}/>}
        {inspectorOpen && <Inspector key={capabilityEpoch} detail={detail}
          allowNodeModeChange={Boolean(selectedThreadId && data.snapshot?.members.filter(m => m.membershipStatus === 'active').length === 1 &&
            data.snapshot.members.some(m => m.membershipStatus === 'active' && m.agentId === activeAgent?.agentId))} approvals={approvals} approvalBusy={approvalBusy} onShowReview={()=>showDetail(null)}
          onResolve={resolveApproval} onBatch={decidePending} grants={grants} onGrant={roomGrants && !roomGrants.error ? addGrant : undefined}
          onRevoke={revokeGrant} grantsError={roomGrants?.error} onReloadGrants={() => reloadGrants(v => v + 1)} onBack={()=>setRightDetail(null)} questions={piQuestions.questions} selectedTaskId={dockSelection?.threadId === (active?.threadId ?? null) ? dockSelection?.taskId ?? null : null} onTaskSelect={taskId => setDockSelection({ threadId: active?.threadId ?? null, taskId })} threadId={active?.threadId} conversationTitle={activeTitle} onCreateWork={beginWork} onConnectDevice={() => openSettings('devices')} workbench={environment.workbench} client={environment.client} theme={theme} onManageAssistant={manageAssistant} onCapabilityDirty={setCapabilityDirty} onLibrary={() => safeInspectorAction(() => { setCapabilityDirty(false); setLibraryOpen(true) })} agents={inspectorAgents} bundles={data.bundles} agent={activeAgent ? displayAgentCopy(activeAgent) : null} mode={inspectorMode} tab={tab} onTab={value => safeInspectorAction(() => { setTab(value); setCapabilityDirty(false) })} onMode={value => safeInspectorAction(() => { setInspectorMode(value); setCapabilityDirty(false) })} onClose={() => safeInspectorAction(() => { setRightDetail(null); setInspectorOpen(false); setExpanded(false); setCapabilityDirty(false) })} onExpand={() => setExpanded(value => !value)} expanded={expanded} onArtifact={setArtifact} loading={data.loading} onOpenConversation={threadId => openConversationById(threadId)}/>}</>}</>}</section>
    </div>
    {(notice || data.error) && <div className="ln-notice" role="alert"><span>{notice || data.error}</span><IconButton icon="refresh" label="重试读取" onClick={() => { setNotice(null); void data.refresh().catch(report) }}/><IconButton icon="close" label="关闭提示" onClick={() => setNotice(null)}/></div>}
    {visitedPanels.studio&&<Suspense fallback={<span role="status" className="ln-loading">正在打开助手编辑…</span>}><AssistantStudio threadId={active?.threadId ?? undefined} onCreatedConversation={openCreatedConversation} catalogEpoch={capabilityEpoch} open={studioOpen} environment={environment} agents={runtimeAgents} onRuntimeSaved={onRuntimeSaved} initialAgentId={studioAgent} initialCreate={studioCreate} theme={theme} onClose={closeStudio} onRefresh={data.refresh} onLibrary={() => setLibraryOpen(true)} onCreateRoom={() => { setStudioOpen(false); setRoomMode('group'); setNewRoom(true) }}/></Suspense>}
    {visitedPanels.room&&<Suspense fallback={<span role="status" className="ln-loading">正在打开新工作…</span>}><RoomDialog open={newRoom} initialMode={roomMode} initialWorkspace={roomInitialWorkspace} environment={environment} agents={data.agents} initialAgentId={activeAgent?.agentId} theme={theme} onClose={() => setNewRoom(false)} onCreated={openCreatedConversation}/></Suspense>}
    {visitedPanels.members && <Suspense fallback={null}><RoomMembersDialog open={membersOpen} environment={environment} agents={runtimeAgents}
      snapshot={data.snapshot} theme={theme} onClose={() => setMembersThreadId(null)} onRefresh={data.refresh}
      onEditAssistant={agentId => { setMembersThreadId(null); manageAssistant(agentId) }}
      onQuickCreateAssistant={() => { setMembersThreadId(null); manageAssistant(undefined, true) }}
      onDeleteRoom={deleteConversation}/></Suspense>}
    {visitedPanels.library&&<Suspense fallback={<span role="status" className="ln-loading">正在打开能力库…</span>}><CapabilityLibrary open={libraryOpen} environment={environment} theme={theme} onClose={() => setLibraryOpen(false)} onChanged={onCapabilitiesChanged}/></Suspense>}
    {pendingInspectorAction && <ConfirmDialog open theme={theme} danger title={t('改动还没保存')} cancelLabel={t('继续编辑')} confirmLabel={t('放弃修改并关闭')} onCancel={() => setPendingInspectorAction(null)}
      onConfirm={() => { setPendingInspectorAction(null); setCapabilityDirty(false); pendingInspectorAction() }}/>}
    {pendingAutomationLeave && <ConfirmDialog open theme={theme} danger title={t('改动还没保存')} cancelLabel={t('继续编辑')} confirmLabel={t('放弃修改并关闭')} onCancel={() => setPendingAutomationLeave(null)}
      onConfirm={() => { setPendingAutomationLeave(null); setAutomationDirty(false); pendingAutomationLeave() }}/>}
    {threadAction?.kind === 'rename' && <SurfaceDialog open theme={theme} title={railLabel('重命名对话', 'Rename conversation')}
      className="ln-rename-dialog" onClose={closeThreadAction} onOpenAutoFocus={event => {
        event.preventDefault()
        renameInput.current?.focus()
        renameInput.current?.select()
      }}>
      <form onSubmit={event => { event.preventDefault(); if (newTitle && newTitle !== threadAction.title) void submitThreadAction() }}>
        <label className="ln-field"><span>{railLabel('对话名称', 'Conversation name')}</span>
          <input ref={renameInput} value={renameTitle} required maxLength={ROOM_NAME_MAX_LENGTH} disabled={threadBusy}
            onChange={event => { setRenameTitle(event.target.value); setThreadError('') }}/>
        </label>
        {threadError && <FormMessage error>{threadError}</FormMessage>}
        <div className="ln-form-actions">
          <button type="button" className="ln-action" onClick={closeThreadAction} disabled={threadBusy}>{t('取消')}</button>
          <button type="submit" className="ln-action is-primary" disabled={threadBusy || !newTitle || newTitle === threadAction.title}>{t('保存')}</button>
        </div>
      </form>
    </SurfaceDialog>}
    {threadAction && threadAction.kind !== 'rename' && <ConfirmDialog open theme={theme} busy={threadBusy}
      title={threadAction.kind === 'delete' ? railLabel('删除对话？', 'Delete conversation?') : railLabel('隐藏对话？', 'Hide conversation?')}
      description={threadError || (threadAction.kind === 'delete'
        ? railLabel(`「${threadAction.title}」删除后无法恢复。`, `“${threadAction.title}” cannot be restored once deleted.`)
        : railLabel(`「${threadAction.title}」会移到「已隐藏」，随时可以恢复。`, `You can restore “${threadAction.title}” from Hidden at any time.`))}
      danger={threadAction.kind === 'delete'}
      confirmLabel={threadAction.kind === 'delete' ? railLabel('删除对话', 'Delete conversation') : railLabel('隐藏对话', 'Hide conversation')}
      onCancel={closeThreadAction} onConfirm={() => void submitThreadAction()}/>}
    <RunStatusDialog open={runSurfaceOpen} port={environment.client} bundle={selectedRunBundle} thread={data.snapshot} agents={data.agents} theme={theme}
      onRefreshWork={data.refresh}
      onClose={() => setRunSurfaceOpen(false)} onCreateWork={() => { setRunSurfaceOpen(false); beginWork() }}
      onArtifact={selection => { setRunSurfaceOpen(false); setArtifact(selection) }}/>
    {artifact && <Suspense fallback={surfaceLoading}><ArtifactView key={`${artifact.bundle.mission.missionId}:${artifact.artifact.artifactId}:${artifact.candidate?.candidateId ?? "none"}`} theme={theme} fallbackFocus={runSurfaceOpener.current} selection={currentArtifact?.selection ?? artifact} contextAvailable={currentArtifact?.contextAvailable ?? false} onQuote={quote => {
      const threadId = artifact.bundle.mission.threadId
      setArtifact(null)
      hydrateDraft(threadId)
      updateComposer({ type: 'edit', key: threadId, patch: { quote } })
      openConversationById(threadId)
    }} onClose={() => setArtifact(null)} onRefresh={data.refresh}/></Suspense>}
    <Dialog.Root open={modal !== null} onOpenChange={open => { if (!open) setModal(null) }}><Dialog.Portal><div className="ln-portal" data-theme={theme}><Dialog.Overlay className="ln-modal-backdrop ln-nested-backdrop"/><Dialog.Content className={`ln-dialog${modal === 'search' ? ' ln-search-dialog' : ''}`} aria-describedby={undefined}
      onOpenAutoFocus={event => { if (searchInput.current) { event.preventDefault(); searchInput.current.focus() } }}><header><Dialog.Title>{modal === 'search' ? t('搜索') : t('会话活动')}</Dialog.Title><Dialog.Close asChild><button type="button" className="ln-icon-button" aria-label={t('关闭')}><Icon name="close"/></button></Dialog.Close></header>
      {modal === 'search' && searchResults && <WorkspaceSearch inputRef={searchInput} results={searchResults} query={query} onQuery={setQuery} onClose={() => setModal(null)}
        onDestination={openDestination} onConversation={openThread} onAssistant={manageAssistant}
        onWork={item => openWork('work', item)} onArtifact={selection => safeInspectorAction(() => setArtifact(selection))}/>}
      {modal === 'history' && <div className="ln-dialog-results"><RunActivityHistory runs={data.snapshot?.agentRuns ?? []} agents={data.agents} sending={sending} onRetry={retryLastRun}/></div>}
    </Dialog.Content></div></Dialog.Portal></Dialog.Root>
  </div>
  </SharePortProvider>
}
