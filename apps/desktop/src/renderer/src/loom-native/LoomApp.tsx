import { batchApproveOption, batchDenyOption, decisionsForApprovals, type BatchDirection } from './ApprovalDockBar'
import type { ApprovalGrant, GrantScope } from './ApprovalDrawerPanel'
import type { ChatDeliveredFile } from './chat-file-delivery'
import type { ResolveApprovalsBatchResult } from '@contracts'
import { readOutbox } from './pending-outbox-store'
import { attentionFactsFromApprovals, summarizeAttention } from './attention'
import { BotBoard } from './BotBoard'
import { PendingInbox } from './PendingInbox'
import type { AgentRunView, ActionApprovalView, LocalAttachmentOwnerLocator, StoredCommandResult,WorkspaceSelection } from '@contracts'
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { BusinessEnvironment } from '../business-environment'
import type { ArtifactSelection, ConversationItem, InspectorTab, InspectorMode, WorkItem } from './types'
import { useLoomData } from './useLoomData'
import { usePiQuestions } from './pi-questions'
import { Sidebar, type SidebarAction } from './Sidebar'
import { installAutoHideScrollbars } from './auto-hide-scrollbars'
import { ConversationView } from './ConversationView'
import { Inspector, attentionFactsFromWork, flattenWork } from './Inspector'
import { withQuote, type ArtifactQuote } from './artifact-quote'
import { SharePortProvider } from './share-dialog'
import { Icon, IconButton } from './icons'
import './native.css'
import './product.css'
import { ConfirmDialog, FormMessage, SurfaceDialog } from './Controls'
import { canDockArtifact, panelFor, modeFor, readerSelection, readPanelPreference } from './workspace-panel'
import { searchWorkspace } from './workspace-search'
import { WorkspaceSearch } from './WorkspaceSearch'
import { QuickAsk } from './QuickAsk'
import { clearQuickAskDraft, createQuickAskHandoff, emptyQuickAskDrafts, quickAskAgents, QuickAskEntriesContext,
  quickAskShortcutMatches, useQuickAskEntries, writeQuickAskDraft, type QuickAskHandoffInput } from './quick-ask'
import type { WorkspaceDestination } from './workspace-destinations'
import { PanelResizeHandle } from './PanelResizeHandle'
import type { SettingsLeaveGuard } from './settings-navigation'
import { guardedSettingsTask, ownerAdminPort, settingsPortKey } from './settings-navigation'
import { DEFAULT_SETTINGS_SECTION, readStoredSettingsSection, settingsStorage, type SettingsSectionId } from './settings-sections'
import { RunStatusDialog } from './RunStatusDialog'
import { RunActivityHistory } from './RunningActivity'
import { storedPanelWidth, fittedPanelWidths, inspectorNeedsOverlay, type PanelSide, type PanelWidths } from './panel-resize'
import { readWorkspaceDefault } from './workspace-defaults'
import { readMcpConnections } from './mcp-service'
import { normalizeRoomName, resolveRoomPermission, ROOM_NAME_MAX_LENGTH, roomPort, type RoomPort } from './room-service'
import { useInterfaceLanguage, useUiText } from '../interface-language'
import { useCurrentUserProfile } from '../CurrentUserProfile'
import { isActiveRootRun } from './progress-question'
import { resolveDualBrainSendAction, useDualBrainSidecar } from './dual-brain-sidecar'
import { formatThreadTitle } from '../camp-title'
import { displayAgentCopy } from '../seed-copy'
import { useAppUpdates } from '../useAppUpdates'
import { UpdateRailBadge, updateApiForShell } from './UpdateRailBadge'
import { createThreadForAgent, readThreadSnapshot, type SendRecipients, type SteerTarget } from './service'
import { readRuntimeSetup, type RuntimeSetupRead } from './runtime-setup-service'
import type { ComposerModelCatalog, RuntimeSaved } from './ComposerModelPicker'
import type { MemberRuntimeConfiguration, ThreadSnapshot } from '@contracts'
import { composerRecipients } from './group-mentions'
import {
  addOutgoing,
  bindOutgoingThread,
  confirmOutgoing,
  createSendQueue,
  enqueueSendQueue,
  hasInFlightOutgoing,
  hasVisibleOutgoing,
  mergeRecoveredDraft,
  reconcileOutgoing,
  removeOutgoing,
  startOutgoing,
  unconfirmedInFlightIds,
  visibleOutgoingForItem,
  type FailedOriginal,
  type OutgoingSend,
  type SendQueue
} from './outgoing-sends'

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
// transport-unknown drafts cannot be discarded by closing a modal. A failed chunk
// still surfaces its own retry surface; ordinary loading never pushes the page.
const AssistantStudio = lazySurface<Parameters<typeof import('./AssistantStudio').AssistantStudio>[0]>(() => import('./AssistantStudio').then(v => ({default:v.AssistantStudio})))
const CapabilityLibrary = lazySurface<Parameters<typeof import('./CapabilityLibrary').CapabilityLibrary>[0]>(() => import('./CapabilityLibrary').then(v => ({default:v.CapabilityLibrary})))
const RoomDialog = lazySurface<Parameters<typeof import('./RoomDialog').RoomDialog>[0]>(() => import('./RoomDialog').then(v => ({default:v.RoomDialog})))
const RoomMembersDialog = lazySurface<Parameters<typeof import('./RoomDialog').RoomMembersDialog>[0]>(() => import('./RoomDialog').then(v => ({default:v.RoomMembersDialog})))

type Props = { environment: BusinessEnvironment; remoteConnection?: ReactNode; onLogout?(): void; initialStartupSnapshot?: unknown; startupStartedAtMs?: number;
  /** Web only: the linked section and the hook that keeps `?section=` in step; Desktop passes neither. */
  initialSettingsSection?: SettingsSectionId | null; onSettingsSectionChange?(section: SettingsSectionId | null): void }
type ArtifactRoute = {
  selection: ArtifactSelection
  focusQuote?: ArtifactQuote
  client: BusinessEnvironment['client']
  originId: string | null
  source: 'chat' | 'inspector' | 'search' | 'run'
  opener: HTMLElement | null
  docked: boolean
}
type Draft = { text: string; files: File[]; quote?: ArtifactQuote | null }
type SendFailure = { message: string; diagnostic: string | null; recovery?: FailedOriginal; recoveries?: FailedOriginal[] }
export type ComposerState = {
  drafts: ReadonlyMap<string, Draft>
  errors: ReadonlyMap<string, SendFailure>
}
type ComposerEvent =
  | { type: 'edit'; key: string; patch: Partial<Draft> }
  | { type: 'hydrate'; key: string; text: string }
  | { type: 'clear-error'; key: string }
  | { type: 'adopt'; threadId: string; from: string }
  | { type: 'fail'; key: string; failure: SendFailure; recovery?: FailedOriginal }
  | { type: 'recover'; key: string }
  | { type: 'consume-recovery'; key: string; original: FailedOriginal }
  | { type: 'consume-command'; threadId: string; commandId: string }

export function emptyComposer(): ComposerState {
  return { drafts: new Map(), errors: new Map() }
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
  if (event.type === 'clear-error') {
    const current = state.errors.get(event.key)
    // Failed originals parked beside a later draft must survive until recovered.
    if (!current || current.recovery || current.recoveries?.length) return state
    const errors = new Map(state.errors)
    errors.delete(event.key)
    return { ...state, errors }
  }
  if (event.type === 'adopt') {
    const origin = state.drafts.get(event.from)
    const drafts = new Map(state.drafts)
    const errors = new Map(state.errors)
    let changed = false
    // Even an explicitly emptied destination draft belongs to its editor.
    if (origin && !state.drafts.has(event.threadId)) {
      drafts.set(event.threadId, origin)
      drafts.set(event.from, { text: '', files: [], quote: null })
      changed = true
    }
    const originError = errors.get(event.from)
    if (originError) {
      const targetError = errors.get(event.threadId)
      if (!targetError) {
        errors.set(event.threadId, originError)
      } else {
        const originParked = originError.recoveries ?? (originError.recovery ? [originError.recovery] : [])
        const targetParked = targetError.recoveries ?? (targetError.recovery ? [targetError.recovery] : [])
        const parked = [...originParked, ...targetParked]
        errors.set(event.threadId, parked.length
          ? { message: originError.message, diagnostic: originError.diagnostic, recovery: parked[0], recoveries: parked }
          : originError)
      }
      errors.delete(event.from)
      changed = true
    }
    return changed ? { ...state, drafts, errors } : state
  }
  if (event.type === 'fail') {
    const previous = state.errors.get(event.key)
    const parked = [...(previous?.recoveries ?? (previous?.recovery ? [previous.recovery] : []))]
    if (event.recovery) parked.push(event.recovery)
    // Failed originals keep their exact files/quotes/@/frozen targets and stay parked;
    // the editor draft is never overwritten or silently merged here.
    const failure: SendFailure = parked.length
      ? { ...event.failure, recovery: parked[0], recoveries: parked }
      : event.failure
    return { ...state, errors: new Map(state.errors).set(event.key, failure) }
  }
  if (event.type === 'recover') {
    const failure = state.errors.get(event.key)
    const parked = failure?.recoveries ?? (failure?.recovery ? [failure.recovery] : [])
    if (!failure || !parked.length) return state
    const [first, ...rest] = parked
    const current = state.drafts.get(event.key)
    const empty = !current || (!current.text.trim() && current.files.length === 0 && !current.quote)
    let nextDraft: Draft
    if (empty) {
      nextDraft = { text: first!.text, files: [...first!.files], quote: first!.quote ?? null }
    } else {
      const pureCurrent = current.files.length === 0 && !current.quote
      const pureOriginal = first!.files.length === 0 && !first!.quote && !first!.recipients && !first!.steerTargets?.length
      // Only explicit pure-text local merging is allowed; complex failed content
      // never silently mixes into a later draft.
      if (!pureCurrent || !pureOriginal) return state
      nextDraft = mergeRecoveredDraft(current, first!)
    }
    const nextFailure: SendFailure = { message: failure.message, diagnostic: failure.diagnostic }
    if (rest.length) { nextFailure.recovery = rest[0]; nextFailure.recoveries = rest }
    return { ...state, drafts: new Map(state.drafts).set(event.key, nextDraft), errors: new Map(state.errors).set(event.key, nextFailure) }
  }
  if (event.type === 'consume-recovery' || event.type === 'consume-command') {
    const key = event.type === 'consume-command' ? event.threadId : event.key
    const failure = state.errors.get(key)
    if (!failure) return state
    const parked = failure.recoveries ?? (failure.recovery ? [failure.recovery] : [])
    // A retry owns its captured draft; an inbox receipt owns only this thread's command.
    const remaining = parked.filter(item => event.type === 'consume-command'
      ? item.commandId !== event.commandId : item !== event.original)
    if (remaining.length === parked.length) return state
    const errors = new Map(state.errors)
    if (!remaining.length) errors.delete(key)
    else errors.set(key, { ...failure, recovery: remaining[0], recoveries: remaining })
    return { ...state, errors }
  }
  return state
}

function sendFailure(error: unknown): SendFailure {
  const record = error && typeof error === 'object' ? error as { code?: unknown; status?: unknown } : null
  const code = typeof record?.code === 'string' ? record.code : ''
  const status = typeof record?.status === 'number' && record.status > 0 ? `HTTP ${record.status}` : ''
  return { message: error instanceof Error ? error.message : '发送未完成，消息已保留。',
    diagnostic: [code, status].filter(Boolean).join(' · ') || null }
}

type ThreadAction = { kind: 'rename' | 'delete'; threadId: string; title: string; expectedVersion: number }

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

function profileModelCatalog(setup: RuntimeSetupRead | null, runtime: MemberRuntimeConfiguration | null): ComposerModelCatalog | null {
  if (!setup) return null
  if (setup.status === 'error') return { status: 'error', models: [], error: setup.message }
  const installation = setup.installations.find(row => row.adapterKind === runtime?.adapterKind
    && row.installationClass === 'managed_default' && row.authScope === 'default')
  return installation?.enabled && installation.pathState === 'valid'
    ? { status: 'ready', models: installation.snapshot?.models ?? [] }
    : { status: 'error', models: [] }
}

export function LoomApp({ environment, onLogout, initialSettingsSection = null, onSettingsSectionChange }: Props) {
  const t = useUiText()
  const interfaceLanguage = useInterfaceLanguage()
  const railLabel = (chinese: string, english: string) => interfaceLanguage === 'en' ? english : chinese
  const { profile: currentUserProfile } = useCurrentUserProfile()
  const resolvedUserDisplayName = currentUserProfile.displayName.trim()
    || environment.cloudPeople?.current?.displayName?.trim()
    || null
  const data = useLoomData(environment)
  const shellUpdates = useAppUpdates(updateApiForShell(environment))
  const piQuestions = usePiQuestions(environment.client)
  const currentClient = useRef(environment.client)
  useLayoutEffect(() => { currentClient.current = environment.client }, [environment.client])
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
    if (currentClient.current !== client) return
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

  // Adapted from rokbot packages/web-ui/src/components/workspace/WorkspacePage.tsx
  // Copyright (c) 2026 rokbot contributors (MIT). Desktop collapse and phone navigation are independent.
  const [compact, setCompact] = useState(() => window.innerWidth <= 800)
  const [desktopSidebar, setDesktopSidebar] = useState(true)
  const [mobileList, setMobileList] = useState(false)
  const sidebarOpen = compact ? mobileList : desktopSidebar
  const setSidebarOpen = compact ? setMobileList : setDesktopSidebar
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [artifactRoute, setArtifactRoute] = useState<ArtifactRoute | null>(null)
  const readerDocked = artifactRoute?.docked === true
  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 800px)')
    const changeLayout = () => { setCompact(narrow.matches); setMobileList(false) }
    narrow.addEventListener('change', changeLayout)
    return () => narrow.removeEventListener('change', changeLayout)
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
      // Resizing an open reader onto a small screen must not reload its iframe or expose a sliver of chat.
      frame.style.setProperty('--ln-inspector-width',String(overlay ? (expanded || readerDocked ? frame.clientWidth : panelWidths.inspector) : sizes.inspector)+'px')
    }
    fit()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fit) : null
    observer?.observe(frame)
    window.addEventListener('resize',fit)
    return () => { observer?.disconnect();window.removeEventListener('resize',fit) }
  },[panelWidths,sidebarOpen,inspectorOpen,expanded,readerDocked])
  const [inspectorMode, setInspectorMode] = useState<InspectorMode>(() => { try { return modeFor(readPanelPreference(sessionStorage.getItem('loom.workspace.panel'))) } catch { return 'work' } })
  const [tab, setTab] = useState<InspectorTab>('details')
  const [profileTab, setProfileTab] = useState('details')
  const [theme, setTheme] = useState<'day' | 'night'>(() => sessionStorage.getItem('loom.native.theme') === 'night' ? 'night' : 'day')
  const [modal, setModal] = useState<'search' | 'history' | null>(null)
  const [quickAskOpen, setQuickAskOpen] = useState(false)
  const [quickAskDrafts, setQuickAskDrafts] = useState(emptyQuickAskDrafts)
  const [quickAskBusy, setQuickAskBusy] = useState(false)
  const [quickAskError, setQuickAskError] = useState<string | null>(null)
  const quickAskOpener = useRef<HTMLElement | null>(null)
  const quickAskEntries = useQuickAskEntries(environment.desktop, environment.client)
  const { shortcut: quickAskSystemShortcut, floating: quickAskFloat } = quickAskEntries
  // A pending creation and its recoverable files belong to one connection only.
  const quickAskHandoff = useMemo(createQuickAskHandoff, [environment.client])
  const handoffOwner = useRef(quickAskHandoff)
  useLayoutEffect(() => {
    if (handoffOwner.current !== quickAskHandoff) {
      handoffOwner.current = quickAskHandoff
      quickAskOpener.current = null
      setQuickAskOpen(false)
      setQuickAskDrafts(emptyQuickAskDrafts())
      setQuickAskBusy(false)
      setQuickAskError(null)
    }
    return () => quickAskHandoff.invalidate()
  }, [quickAskHandoff])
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
    setSettingsSection(null); setCapabilityDirty(false); setCanvasOpen(false); setMobileList(false); setAutomationsOpen(true)
  }))
  // The page's unsaved edits guard the same navigations the settings page does.
  const leaveAutomations = (action: () => void) => { if (automationsOpen && automationDirty) setPendingAutomationLeave(() => action); else action() }
  // Canvas is a page beside conversations, never a dialog over a dirty settings or automation draft.
  const openCanvas = () => leaveSettings(() => safeInspectorAction(() => {
    setSettingsSection(null); setCapabilityDirty(false)
    leaveAutomations(() => { setAutomationsOpen(false); setAutomationDirty(false); setCanvasOpen(true); setExpanded(false) })
  }))
  useEffect(() => {
    if (!showChatCatalog) return
    let alive = true
    void readMcpConnections(environment.client).then(read => {
      if (alive && read.status === 'ready') setHasMcpConnection(read.connections.length > 0)
    })
    return () => { alive = false }
  }, [environment.client, showChatCatalog])
  const searchTrigger = useRef<HTMLButtonElement>(null)
  const settingsTrigger = useRef<HTMLButtonElement>(null)
  const appsTrigger = useRef<HTMLButtonElement>(null)
  const settingsOpener = useRef<HTMLElement | null>(null)
  const settingsSurface = useRef<HTMLDivElement>(null)
  // A direct settings link must not start the underlying workspace until first use.
  const [workspaceStarted, setWorkspaceStarted] = useState(!initialSettingsSection)
  useEffect(() => { if (!settingsSection) setWorkspaceStarted(true) }, [settingsSection])
  const openSettings = (id?: SettingsSectionId) => leaveAutomations(() => safeInspectorAction(() => {
    if (!settingsSection) {
      const opener = document.activeElement
      settingsOpener.current = opener instanceof HTMLElement ? opener : null
      // Tear down a remote control session or an editor the user chose to discard.
      if (capabilityDirty || (inspectorOpen && panelFor(inspectorMode, tab) === 'computer')) closeInspector()
    }
    setAutomationDirty(false); setAutomationsOpen(false); setCapabilityDirty(false); setCanvasOpen(false)
    setSettingsSection(id ?? settingsSection ?? readStoredSettingsSection(settingsStorage()))
  }))
  // The page owns the section; the Web entry mirrors it into `?section=` and clears it again.
  useEffect(() => { onSettingsSectionChange?.(settingsSection) }, [settingsSection, onSettingsSectionChange])
  const [runSurfaceOpen, setRunSurfaceOpen] = useState(false)
  const runSurfaceOpener = useRef<HTMLElement | null>(null)
  const [roomInitialWorkspace,setRoomInitialWorkspace] = useState<WorkspaceSelection|null>(null)
  const [roomMode, setRoomMode] = useState<'assistant' | 'group' | 'work'>('group')
  // The sidebar’s create menu opens the same editor in two different modes.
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
  const [capabilityDirty, setCapabilityDirty] = useState(false)
  useEffect(() => {
    if (compact && !capabilityDirty && !readerDocked) setInspectorOpen(false)
  }, [compact])
  const [pendingInspectorAction, setPendingInspectorAction] = useState<(() => void) | null>(null)
  const safeInspectorAction = (action: () => void) => { if (capabilityDirty) setPendingInspectorAction(() => action); else action() }
  const openCreatedConversation: typeof data.openConversation = (...args) => guardedSettingsTask(leaveSettings, () => {
    setSettingsSection(null); setCanvasOpen(false); setMobileList(false)
    if (!capabilityDirty) closeInspector()
    return data.openConversation(...args)
  })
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
  const modalOpener = useRef<HTMLElement | null>(null)
  const openModal = useCallback((kind: 'search' | 'history') => {
    // React may autofocus the search input before Radix mounts its focus scope.
    modalOpener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (kind === 'search') setQuery('')
    setModal(kind)
  }, [])
  const [notice, setNotice] = useState<string | null>(null)
  const [approvalBusy, setApprovalBusy] = useState(false)
  const [stoppingRunIds, setStoppingRunIds] = useState<readonly string[]>([])
  const [composer, setComposer] = useState(emptyComposer)
  const composerRef = useRef(composer)
  const [outgoing, setOutgoing] = useState<readonly OutgoingSend[]>([])
  const outgoingRef = useRef<readonly OutgoingSend[]>([])
  const updateOutgoing = (next: readonly OutgoingSend[]) => {
    if (next === outgoingRef.current) return
    outgoingRef.current = next
    setOutgoing(next)
  }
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
  const closeInspector = () => {
    setArtifactRoute(null); setRightDetail(null); setInspectorOpen(false); setExpanded(false); setCapabilityDirty(false)
  }
  const showDetail = (file: ChatDeliveredFile|null) => {
    if (!selectedThreadId) return
    safeInspectorAction(() => {
      setCapabilityDirty(false)
      if (readerDocked) { setArtifactRoute(null); setExpanded(false) }
      setRightDetail({threadId:selectedThreadId,file}); setInspectorOpen(true)
    })
  }
  const toggleReview = () => { if (inspectorOpen && detail && !detail.file) setRightDetail(null); else showDetail(null) }
  // Reject a stale route during render, before the new client can read the previous host's IDs.
  const artifact = artifactRoute && artifactRoute.client === environment.client && artifactRoute.originId === data.selectedId
    && (!artifactRoute.docked || (inspectorOpen && !canvasOpen && !automationsOpen && selectedThreadId === artifactRoute.selection.bundle.mission.threadId))
    ? artifactRoute : null
  // Do not transiently mount the old asset tiles on a different client while clearing the route.
  const showInspector = inspectorOpen && (!artifactRoute || !!artifact)
  useLayoutEffect(() => {
    if (artifactRoute && !artifact) {
      setArtifactRoute(null)
      if (artifactRoute.docked || artifactRoute.client !== environment.client) {
        setRightDetail(null); setInspectorOpen(false); setExpanded(false)
      }
    }
  }, [artifactRoute, artifact, environment.client])
  const currentArtifact = useMemo(() => artifact && readerSelection(artifact.selection, data.bundles), [artifact, data.bundles])
  const sidebarFocus = () => searchTrigger.current ?? appsTrigger.current ??
    frameRef.current?.querySelector<HTMLElement>('.ln-chat-sidebar-toggle, .ln-surface-return') ?? null
  const searchOpener = () => modalOpener.current?.isConnected && modalOpener.current !== document.body
    ? modalOpener.current : sidebarFocus()
  const openArtifact = (selection: ArtifactSelection, source: ArtifactRoute['source'] = 'chat', focusQuote?: ArtifactQuote) => {
    const opener = source === 'run' ? runSurfaceOpener.current ?? appsTrigger.current : source === 'search'
      ? searchOpener() : document.activeElement
    safeInspectorAction(() => {
      if (currentClient.current !== environment.client) return
      if (focusQuote && latestSnapshotRef.current?.thread.id !== selection.bundle.mission.threadId) return
      const hasRoom = !compact && !canvasOpen && !automationsOpen && !settingsSection
        && !inspectorNeedsOverlay(frameRef.current?.clientWidth || window.innerWidth, panelWidths, sidebarOpen)
      const docked = canDockArtifact(readerSelection(selection, data.bundles), selectedThreadId, hasRoom)
      if (docked) {
        setRightDetail(null); setMobileList(false); setInspectorOpen(true); setExpanded(false); setCapabilityDirty(false)
        // Returning from a document must never implicitly reconnect the remote desktop.
        if (panelFor(inspectorMode, tab) === 'computer') setInspectorMode('assets')
      } else if (readerDocked || capabilityDirty || (inspectorOpen && panelFor(inspectorMode, tab) === 'computer')) closeInspector()
      setArtifactRoute({ selection, source, docked, focusQuote, client: environment.client, originId: data.selectedId,
        opener: opener instanceof HTMLElement && opener !== document.body ? opener : null })
    })
  }
  const closeArtifact = (back = false) => {
    if (!artifact?.docked) { setArtifactRoute(null); return }
    if (back) {
      setArtifactRoute(null); setExpanded(false)
      if (artifact.source !== 'inspector') { setInspectorMode('assets'); setDockSelection(null) }
    } else closeInspector()
    requestAnimationFrame(() => {
      const frame = frameRef.current
      if (!frame || frame.inert || currentClient.current !== artifact.client
        || latestSnapshotRef.current?.thread.id !== artifact.selection.bundle.mission.threadId
        || document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      const { bundle, artifact: file } = artifact.selection
      const target = back
        ? Array.from(frame.querySelectorAll<HTMLElement>('.ln-asset-row')).find(row =>
            row.dataset.missionId === bundle.mission.missionId && row.dataset.artifactId === file.artifactId)
          ?? frame.querySelector<HTMLElement>('.ln-dock-tabs [aria-selected="true"], .ln-profile-sheet-tabs [aria-selected="true"]')
        : artifact.opener?.isConnected ? artifact.opener : sidebarFocus() ?? frame.querySelector<HTMLElement>('.ln-chat-work-toggle')
      target?.focus({ preventScroll: !back })
    })
  }
  const activeAgent = runtimeAgents.find(agent => agent.agentId === (active?.agentId || data.snapshot?.thread.defaultLeadAgentId)) ?? null
  const quickAskActiveMembers = data.snapshot?.thread.id === active?.threadId
    ? data.snapshot?.members.filter(member => member.membershipStatus === 'active') ?? []
    : []
  const quickAskSingleAgentId = active?.threadId && quickAskActiveMembers.length === 1
    && quickAskActiveMembers[0]?.agentId === activeAgent?.agentId ? activeAgent?.agentId ?? null : null
  const settingsAgent = quickAskSingleAgentId
    ? runtimeAgents.find(row => row.agentId === quickAskSingleAgentId && !row.removedAt && row.presence !== 'removed') : undefined
  // A missing/stale roster is not a one-to-one chat. Never edit a group's lead while switching threads.
  const canConfigureModel = active?.threadId ? Boolean(settingsAgent) : !data.snapshot && Boolean(active?.agentId)
  const quickAskContextRef = useRef({ client: environment.client, threadId: quickAskSingleAgentId ? active?.threadId ?? null : null, agentId: quickAskSingleAgentId })
  quickAskContextRef.current = { client: environment.client, threadId: quickAskSingleAgentId ? active?.threadId ?? null : null, agentId: quickAskSingleAgentId }
  // A stale sidecar also resolves false. Never resubmit its already-committed
  // question after navigation (including A → B → A) or an account change.
  const sidecarGeneration = useRef(0)
  useLayoutEffect(() => () => { sidecarGeneration.current++ }, [environment.client, active?.threadId, quickAskSingleAgentId])
  const dualBrainSidecar = useDualBrainSidecar({
    client: environment.client,
    eventSource: environment.workbench,
    threadId: quickAskSingleAgentId ? active?.threadId ?? null : null,
    agentId: quickAskSingleAgentId,
    userDisplayName: resolvedUserDisplayName,
    onSettled: () => { void data.refresh().catch(() => undefined) }
  })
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
  const recoverBlocked = Boolean(composerError?.recovery && (() => {
    const recovery = composerError.recovery!
    const empty = !draft.text.trim() && draft.files.length === 0 && !draft.quote
    const pureCurrent = draft.files.length === 0 && !draft.quote
    const pureOriginal = recovery.files.length === 0 && !recovery.quote && !recovery.recipients && !recovery.steerTargets?.length
    return !empty && !(pureCurrent && pureOriginal)
  })())
  const latestSnapshotRef = useRef<ThreadSnapshot | null>(data.snapshot)
  latestSnapshotRef.current = data.snapshot
  const visibleOutgoing = useMemo(() => visibleOutgoingForItem(outgoing, active, data.snapshot), [outgoing, active, data.snapshot])
  const pendingConfirmationIds = useMemo(() => unconfirmedInFlightIds(outgoing, data.snapshot), [outgoing, data.snapshot])
  // Only queued/sending rows are in flight; confirmed rows awaiting their snapshot
  // echo stay visible but do not disable attachments, quotes or retries.
  const sending = visibleOutgoing.some(entry => entry.status !== 'confirmed')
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
  const report = useCallback((error: unknown) => setNotice(error instanceof Error ? error.message : String(error)), [])
  const { refresh } = data
  const onCapabilitiesChanged = useCallback(() => {
    // A settings save may refresh capabilities underneath an open archive. Keep its reader mounted.
    if (!readerDocked) setCapabilityEpoch(value => value + 1)
    void refresh().catch(report)
  }, [refresh, report, readerDocked])
  // Leaving the settings page goes through its unsaved-changes guard (SettingsPage `guardSettingsLeave`).
  const settingsLeaveGuard = useRef<SettingsLeaveGuard | null>(null)
  const registerSettingsLeave = useRef((guard: SettingsLeaveGuard | null) => { settingsLeaveGuard.current = guard }).current
  const leaveSettings: SettingsLeaveGuard = (action, keep) => { const guard = settingsSection ? settingsLeaveGuard.current : null; if (guard) guard(action, keep); else action() }
  const closeSettings = () => leaveSettings(() => setSettingsSection(null))
  // Ordinary thread navigation returns to chat. Explicit work-result navigation uses selectNow directly.
  const select = (item: ConversationItem, remember = true, taskId: string | null = null) => leaveSettings(() => {
    closeInspector()
    void selectNow(item, remember, taskId)
  })
  const selectNow = async (item: ConversationItem, remember: boolean, taskId: string | null) => {
    setSettingsSection(null)
    setCanvasOpen(false)
    setRightDetail(null)
    setDockSelection({ threadId: item.threadId, taskId })
    if (remember && selectionHistory.current[historyIndex.current]?.id !== item.id) {
      selectionHistory.current = [...selectionHistory.current.slice(0, historyIndex.current + 1), item]
      historyIndex.current = selectionHistory.current.length - 1; updateHistory(value => value + 1)
    }
    setMobileList(false)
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
      closeInspector(); setMobileList(false)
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
      else setMobileList(false)
    }))
  }
  const showMembers = () => {
    if (active?.threadId) setMembersThreadId(active.threadId)
    else beginConversation()
  }
  const prepareThreadAction = async (kind: ThreadAction['kind'] | 'hide', item: ConversationItem) => {
    const { threadId } = item
    if (!threadId) return
    const ticket = ++actionTicket.current
    setThreadError('')
    try {
      if (kind === 'hide') {
        await data.setHidden(threadId, true)
        return
      }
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
      if (threadAction.kind === 'delete') await deleteConversation(threadId, threadAction.expectedVersion)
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
  const sendQueues = useRef(new Map<string, SendQueue>())
  const localSendId = useRef(0)
  useEffect(() => {
    const snapshot = data.snapshot
    if (!snapshot || !outgoingRef.current.length) return
    const ids = new Set(snapshot.messages.map(message => message.id))
    updateOutgoing(reconcileOutgoing(outgoingRef.current, snapshot.thread.id, ids))
  }, [data.snapshot])

  const failRecovery = (entry: OutgoingSend, commandId?: string): FailedOriginal | undefined => entry.consume
    ? { ...entry.draft, ...(entry.recipients ? { recipients: entry.recipients } : {}),
        ...(entry.steerTargets?.length ? { steerTargets: entry.steerTargets } : {}),
        ...(commandId ? { commandId } : {}) } : undefined

  const stopQueuedSend = (entry: OutgoingSend, queue: SendQueue): void => {
    updateOutgoing(removeOutgoing(outgoingRef.current, entry.localId))
    const key = entry.threadId ?? queue.threadId ?? entry.originKey
    const base = failRecovery(entry)
    const recovery = base ? { ...base, distinctAttempt: true } : undefined
    updateComposer({ type: 'fail', key, failure: { message: t('前一条消息未成功发送，本条未发送。请先处理前一条消息。'), diagnostic: null }, ...(recovery ? { recovery } : {}) })
  }

  const executeSend = async (
    entry: OutgoingSend, queue: SendQueue, queuedBehind: boolean, distinct: boolean,
    consumeRecovery?: { original: FailedOriginal }
  ): Promise<boolean> => {
    try {
      const result = await data.send(
        withQuote(entry.draft.text, entry.draft.quote ?? null),
        entry.draft.files,
        entry.recipients,
        createdThreadId => {
          queue.threadId = createdThreadId
          const threadKey = `thread:${createdThreadId}`
          if (sendQueues.current.get(threadKey) !== queue) {
            sendQueues.current.set(threadKey, queue)
            queue.keys.add(threadKey)
          }
          updateOutgoing(bindOutgoingThread(outgoingRef.current, entry.originKey, createdThreadId))
          updateComposer({ type: 'adopt', threadId: createdThreadId, from: entry.originKey })
        },
        {
          itemId: entry.itemId,
          threadId: entry.threadId ?? queue.threadId,
          agentId: entry.agentId,
          freshSteer: queuedBehind,
          distinctAttempt: distinct,
          freshDraft: true,
          steerTargets: entry.steerTargets,
          onPrepared: snapshot => {
            const ids = snapshot ? snapshot.messages.map(message => message.id) : []
            updateOutgoing(startOutgoing(outgoingRef.current, entry.localId, ids))
          }
        }
      )
      if (result.threadMessageId) {
        let next = confirmOutgoing(outgoingRef.current, entry.localId, result.threadMessageId)
        // Echo may already be in the snapshot before the receipt: close this row by
        // exact id immediately so a later snapshot missing the id cannot revive it.
        const latest = latestSnapshotRef.current
        if (latest && latest.thread.id === result.threadId) {
          next = reconcileOutgoing(next, result.threadId, new Set(latest.messages.map(message => message.id)))
        }
        updateOutgoing(next)
      } else updateOutgoing(removeOutgoing(outgoingRef.current, entry.localId))
      if (consumeRecovery) updateComposer({ type: 'consume-recovery', key: result.threadId, original: consumeRecovery.original })
      return true
    } catch (error) {
      updateOutgoing(removeOutgoing(outgoingRef.current, entry.localId))
      const key = entry.threadId ?? queue.threadId ?? entry.originKey
      const commandId = typeof (error as { commandId?: unknown })?.commandId === 'string' ? (error as { commandId: string }).commandId : undefined
      const recovery = failRecovery(entry, commandId)
      updateComposer({ type: 'fail', key, failure: sendFailure(error), ...(recovery ? { recovery } : {}) })
      return false
    }
  }

  // Runs synchronously up to enqueue so a double Enter/click cannot consume the draft
  // twice; the returned promise reports the real receipt outcome to callers that await it.
  const submit = async (key: string, submitted: Draft, recipients?: SendRecipients, consume = true, options?: {
    createdAgentId?: string; distinctAttempt?: boolean; explicitRetry?: boolean; sidecarFallback?: boolean
    steerTargets?: readonly SteerTarget[]; consumeRecovery?: { original: FailedOriginal }
  }): Promise<boolean> => {
    // A stale render or a second Enter/click must not consume the same draft twice.
    // Object identity also keeps two identical texts as two distinct sends.
    if (consume && composerRef.current.drafts.get(key) !== submitted) return false
    if (!submitted.text.trim() && submitted.files.length === 0) return false
    // The creation receipt can precede React's navigation render. Bind the exact new thread
    // now, rather than letting a missing row create a second thread or borrow the old agent.
    const item = options?.createdAgentId ? { id: key, threadId: key, agentId: options.createdAgentId }
      : data.conversations.find(entry => entry.id === key) ?? (active?.id === key ? active : null)
    // A sidecar consumed the original draft already. Like a plain editor send,
    // it can queue behind the optimistic first task without consuming new typing.
    if (!consume && !options?.sidecarFallback && hasInFlightOutgoing(outgoingRef.current, item, latestSnapshotRef.current)) return false
    const threadId = item?.threadId ?? null
    const targetKey = threadId ? `thread:${threadId}` : `item:${item?.id ?? key}`
    const hasAddressing = Boolean(recipients && (recipients.memberAgentIds !== undefined || recipients.allMembers !== undefined || recipients.mentions !== undefined))
    const plainText = !hasAddressing && submitted.files.length === 0 && !submitted.quote
    let queue = sendQueues.current.get(targetKey)
    // Complex sends (attachments/quotes/mentions/groups) keep the single-send contract;
    // only plain single-chat text may queue behind an earlier send.
    if (!plainText && ((queue?.count ?? 0) > 0 || hasInFlightOutgoing(outgoingRef.current, item, latestSnapshotRef.current))) return false
    if (!queue) {
      queue = createSendQueue(threadId)
      sendQueues.current.set(targetKey, queue)
    }
    const activeQueue: SendQueue = queue
    activeQueue.keys.add(targetKey)
    if (activeQueue.threadId) {
      const threadKey = `thread:${activeQueue.threadId}`
      if (sendQueues.current.get(threadKey) !== activeQueue) {
        sendQueues.current.set(threadKey, activeQueue)
        activeQueue.keys.add(threadKey)
      }
    }
    const queuedBehind = activeQueue.count > 0 || hasVisibleOutgoing(outgoingRef.current, item, latestSnapshotRef.current)
    // Ordinary editor sends are new intent even when the body repeats an earlier
    // unknown command; only explicit user retries may reuse that commandId.
    const distinct = options?.distinctAttempt === true || options?.explicitRetry !== true
    const baseRecipients: SendRecipients | undefined = hasAddressing ? {
      ...(recipients?.memberAgentIds !== undefined ? { memberAgentIds: recipients.memberAgentIds } : {}),
      ...(recipients?.allMembers !== undefined ? { allMembers: recipients.allMembers } : {}),
      ...(recipients?.mentions !== undefined ? { mentions: recipients.mentions } : {})
    } : undefined
    const recipientTargets = (recipients as { steerTargets?: unknown } | undefined)?.steerTargets
    const capturedSteerTargets = options?.steerTargets
      ?? (Array.isArray(recipientTargets) ? recipientTargets as readonly SteerTarget[] : undefined)
    const entry: OutgoingSend = {
      localId: `out-${++localSendId.current}`,
      originKey: key,
      itemId: item?.id ?? null,
      threadId,
      agentId: baseRecipients?.memberAgentIds?.[0] ?? item?.agentId ?? (data.snapshot?.thread.id === threadId ? data.snapshot.thread.defaultLeadAgentId : null) ?? null,
      draft: { text: submitted.text, files: [...submitted.files], quote: submitted.quote ?? null },
      recipients: baseRecipients,
      steerTargets: capturedSteerTargets,
      consume: consume || options?.sidecarFallback === true,
      status: 'queued',
      threadMessageId: null,
      baselineIds: [],
      createdAt: new Date().toISOString()
    }
    if (consume) updateComposer({ type: 'edit', key, patch: { text: '', files: [], quote: null } })
    updateComposer({ type: 'clear-error', key })
    updateOutgoing(addOutgoing(outgoingRef.current, entry))
    return enqueueSendQueue(activeQueue, () => executeSend(entry, activeQueue, queuedBehind, distinct, options?.consumeRecovery), {
      onStopped: () => stopQueuedSend(entry, activeQueue),
      onIdle: () => {
        for (const queueKey of activeQueue.keys) {
          if (sendQueues.current.get(queueKey) === activeQueue) sendQueues.current.delete(queueKey)
        }
      }
    })
  }
  const send = (recipients?: SendRecipients, explicitRetry = false) => {
    if (!explicitRetry && composerRef.current.drafts.get(draftKey) === draft) {
      const snapshot = data.snapshot
      const threadMatches = Boolean(active?.threadId && snapshot?.thread.id === active.threadId)
      const activeThreadRuns = threadMatches
        ? snapshot!.agentRuns.filter(run => (run.status === 'running' || run.status === 'queued')
            && isActiveRootRun(run) && !run.waitReason && run.cancelRequestedAt === null
            && !stoppingRunIds.includes(run.id))
        : []
      const hasPendingGate = threadMatches && (
        snapshot!.approvals.some(approval => approval.status === 'pending')
        || piQuestions.questions.some(question => question.threadId === snapshot!.thread.id)
      )
      const hasActiveSingleRun = Boolean(
        quickAskSingleAgentId && !hasPendingGate
        && (visibleOutgoing.length > 0 || (activeThreadRuns.length > 0
          && activeThreadRuns.every(run => run.agentId === quickAskSingleAgentId)))
      )
      const canSteer = Boolean((recipients as { steerTargets?: readonly SteerTarget[] } | undefined)?.steerTargets?.length)
      const action = resolveDualBrainSendAction({
        text: draft.text,
        isGroup: quickAskActiveMembers.length > 1,
        hasFiles: draft.files.length > 0,
        hasQuote: Boolean(draft.quote),
        hasActiveRun: hasActiveSingleRun,
        canSteer,
        hasClient: Boolean(environment.client)
      })
      if (action === 'sidecar' && !dualBrainSidecar.sendingSidecar) {
        const sidecarText = draft.text
        const generation = sidecarGeneration.current
        updateComposer({ type: 'edit', key: draftKey, patch: { text: '' } })
        updateComposer({ type: 'clear-error', key: draftKey })
        void dualBrainSidecar.sendSidecar(sidecarText).then(ok => {
          if (!ok && generation === sidecarGeneration.current) {
            void submit(draftKey, { text: sidecarText, files: [] }, recipients, false, { sidecarFallback: true })
          }
        })
        return
      }
      if (action === 'abort' && activeThreadRuns[0]) {
        updateComposer({ type: 'edit', key: draftKey, patch: { text: '' } })
        updateComposer({ type: 'clear-error', key: draftKey })
        void stopRun(activeThreadRuns[0])
        return
      }
    }
    void submit(draftKey, draft, recipients, true, { explicitRetry })
  }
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
    if (sending || hasInFlightOutgoing(outgoingRef.current, active, latestSnapshotRef.current)) return
    const last = data.snapshot?.messages.filter(message => (message.authorType === 'user' || message.authorType === 'external_principal') && !message.withdrawn).at(-1)
    if (!last?.body.trim()) return
    const notice = '【重试】先检查已有成果，不重复外部操作。'
    const text = last.body.startsWith(notice) ? last.body : `${notice}\n\n${last.body}`
    void submit(draftKey, { text, files: [] }, retryRecipients(last.body), false, { explicitRetry: true })
  }
  // An OpenUI card's button continues the conversation with its own words instead of the composer's draft.
  const sendPrompt = async (text: string) => {
    if (!text.trim()) return false
    return submit(draftKey, { text, files: [] }, undefined, false)
  }
  const retryingFailed = useRef(new Set<string>())
  const retryFailed = (key: string) => {
    if (retryingFailed.current.has(key)) return
    const failure = composerRef.current.errors.get(key)
    const failed = failure?.recovery ?? failure?.recoveries?.[0]
    if (!failed) return
    retryingFailed.current.add(key)
    void submit(key, { text: failed.text, files: failed.files, quote: failed.quote ?? null }, failed.recipients, false, {
      explicitRetry: true,
      distinctAttempt: failed.distinctAttempt === true,
      steerTargets: failed.steerTargets,
      consumeRecovery: { original: failed }
    }).finally(() => { retryingFailed.current.delete(key) })
  }
  const setQuickAskDraft = (agentId: string, text: string) => {
    setQuickAskDrafts(current => writeQuickAskDraft(current, agentId, text))
  }
  const handoffQuickAsk = async (
    input: QuickAskHandoffInput,
    options: { sendNow?: boolean; clearQuickAskDraft?: boolean; context?: { client: BusinessEnvironment['client']; threadId?: string | null; agentId: string } } = {}
  ) => {
    if (handoffOwner.current !== quickAskHandoff || quickAskHandoff.busy) return
    const client = options.context?.client ?? environment.client
    const expectedThreadId = options.context?.threadId ?? null
    const expectedAgentId = options.context?.agentId ?? input.agentId
    const files = input.files ? [...input.files] : []
    const fromQuickAsk = !options.context
    setQuickAskBusy(true)
    setQuickAskError(null)
    try {
      const result = await quickAskHandoff.handoff(input, quickAskAgents(data.agents), {
        createThread: async agentId => {
          const id = await createThreadForAgent(client, agentId)
          // A malformed creation receipt must not overwrite an existing composer.
          return id === draftKey || id === active?.threadId || composerRef.current.drafts.has(id) ? '' : id
        },
        fillDraft: (threadId, text, attachedFiles) => {
          // Only the brand-new thread's key receives the handoff draft and its
          // confirmed files. The current thread's draft/files/quote are untouched.
          updateComposer({ type: 'edit', key: threadId, patch: attachedFiles?.length ? { text, files: [...attachedFiles] } : { text } })
        },
        clearDraft: (agentId, expectedText) => {
          setQuickAskDrafts(current => clearQuickAskDraft(current, agentId, expectedText))
        },
        openConversation: threadId => openCreatedConversation(threadId)
      }, {
        clearQuickAskDraft: options.clearQuickAskDraft !== false,
        sendNow: fromQuickAsk && options.sendNow ? (threadId, agentId) => {
          // A previously failed open may have left an editable draft. Never send a later edit.
          const next = composerRef.current.drafts.get(threadId)
          if (!next || next.text !== input.text || next.quote || next.files.length !== files.length
            || files.some((file, index) => next.files[index] !== file)) return false
          void submit(threadId, next, undefined, true, { createdAgentId: agentId })
          return true
        } : undefined,
        scopeKey: client,
        isCurrent: () => {
          const current = quickAskContextRef.current
          if (current.client !== client) return false
          if (expectedThreadId && (current.threadId !== expectedThreadId || current.agentId !== expectedAgentId)) return false
          return true
        }
      })
      if (handoffOwner.current !== quickAskHandoff) return
      if (result.status === 'done') {
        setQuickAskOpen(false)
        return
      }
      if (result.status === 'stale' || result.status === 'busy') return
      if (result.status === 'invalid') {
        setNotice(result.message)
        if (fromQuickAsk) setQuickAskError(result.message)
        return
      }
      if (result.status === 'create-failed') {
        if (fromQuickAsk) setQuickAskError(result.message)
        else setNotice(result.message)
        return
      }
      if (fromQuickAsk) setQuickAskOpen(false)
      setNotice(result.message)
      void Promise.resolve().then(() => data.refresh?.()).catch(() => undefined)
    } catch {
      if (handoffOwner.current !== quickAskHandoff) return
      const message = t('会话创建结果暂时不可用，请重试。')
      setNotice(message)
      if (fromQuickAsk) setQuickAskError(message)
    } finally {
      if (handoffOwner.current === quickAskHandoff) setQuickAskBusy(false)
    }
  }
  const startNewTaskFromDraft = (text: string) => {
    if (!text.trim()) return
    const context = quickAskContextRef.current
    if (!context.threadId || !context.agentId) return
    void handoffQuickAsk({ agentId: context.agentId, text }, {
      clearQuickAskDraft: false,
      context: { client: context.client, threadId: context.threadId, agentId: context.agentId }
    })
  }
  const openInspector = (mode: InspectorMode = 'work', item?: WorkItem) => leaveSettings(() => safeInspectorAction(() => { setSettingsSection(null)
    leaveAutomations(() => {
      if (mode === 'profile') setProfileTab('details')
      setAutomationsOpen(false); setCanvasOpen(false); setMobileList(false); setCapabilityDirty(false); setArtifactRoute(null); setRightDetail(null); setInspectorMode(mode); setInspectorOpen(true); setExpanded(false)
      if (!item) return
      const conversation = data.conversations.find(row => row.threadId === item.mission.threadId)
      if (conversation) void selectNow(conversation, true, item.task.taskId)
      else {
        setDockSelection({ threadId: item.mission.threadId, taskId: item.task.taskId })
        void data.openConversation(item.mission.threadId).catch(report)
      }
    })
  }))

  const toggleProfileDrawer = () => {
    if (inspectorOpen && inspectorMode === 'profile') closeInspector()
    else openInspector('profile')
  }

  // Quick ask only opens from a clean workspace surface: never over unsaved
  // settings/capability edits or another dialog, and never while IME is composing.
  const quickAskUnavailable = Boolean(modal !== null || newRoom || studioOpen || libraryOpen || membersThreadId !== null
    || boardOpen || pendingOpen || runSurfaceOpen || threadAction !== null || artifact !== null
    || pendingInspectorAction !== null || pendingAutomationLeave !== null || settingsSection !== null
    || automationsOpen || capabilityDirty)
  const openQuickAsk = (opener?: HTMLElement | null): boolean => {
    if (quickAskOpen || quickAskUnavailable) return false
    if (typeof document !== 'undefined' && Array.from(document.querySelectorAll('[data-slot="dialog"], [role="dialog"], [role="alertdialog"], [role="menu"]')).some(dialog => dialog.getAttribute('data-state') !== 'closed')) return false
    quickAskOpener.current = opener ?? (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null)
    setQuickAskError(null)
    quickAskSystemShortcut.refresh()
    quickAskFloat.refresh()
    setQuickAskOpen(true)
    return true
  }
  const canWake = quickAskSystemShortcut.enabled || quickAskFloat.enabled
  const quickAskActionRef = useRef({ open: quickAskOpen, openQuickAsk, canWake })
  quickAskActionRef.current = { open: quickAskOpen, openQuickAsk, canWake }
  const quickAskShortcutBridge = environment.desktop?.quickAskShortcut
  useEffect(() => {
    if (!quickAskShortcutBridge) return
    // Both desktop entries publish through this one subscription.
    let live = true
    const unsubscribe = quickAskShortcutBridge.onRequested(() => {
      if (live && quickAskActionRef.current.canWake) quickAskActionRef.current.openQuickAsk()
    })
    return () => { live = false; unsubscribe() }
  }, [quickAskShortcutBridge, environment.client])
  const closeQuickAsk = () => {
    quickAskHandoff.invalidate()
    setQuickAskOpen(false)
    setQuickAskError(null)
  }
  // The shortcut listener outlives any single render; read the live settings
  // entry so `Cmd/Ctrl+,` cannot reopen with a stale settings/draft closure.
  const openSettingsRef = useRef(openSettings)
  openSettingsRef.current = openSettings
  useEffect(() => {
    document.title = 'LOOM'
    const platform = typeof navigator !== 'undefined' ? navigator.platform : ''
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (event.key.toLowerCase() === 'k' && event.shiftKey && (event.metaKey || event.ctrlKey) && !event.altKey) {
        if (quickAskShortcutMatches(event, platform) && quickAskActionRef.current.openQuickAsk()) event.preventDefault()
        return
      }
      if (quickAskActionRef.current.open) return
      if (document.querySelector('[role="dialog"]:not(.ln-settings-surface):not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"]), [role="menu"]:not([data-state="closed"])')) return
      if (settingsSurface.current && (event.metaKey || event.ctrlKey) && [',', 'b'].includes(event.key.toLowerCase())) {
        event.preventDefault(); return
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') { event.preventDefault(); openModal('search') }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'b') { event.preventDefault(); setSidebarOpen(value => !value) }
      if ((event.metaKey || event.ctrlKey) && event.key === ',') { event.preventDefault(); openSettingsRef.current() }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [setSidebarOpen, openModal])
  useEffect(() => { sessionStorage.setItem('loom.native.theme', theme) }, [theme])
  useEffect(() => {
    if (inspectorMode === 'profile') return
    try { sessionStorage.setItem('loom.workspace.panel', panelFor(inspectorMode, tab)) } catch { /* View remains usable without storage. */ }
  }, [inspectorMode, tab])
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
    if (item) openInspector('work', item)
  }
  const openRunSurface = () => {
    runSurfaceOpener.current = modal === 'search' ? searchOpener()
      : document.activeElement instanceof HTMLElement ? document.activeElement : appsTrigger.current
    setRunSurfaceOpen(true)
    // Re-read the work bundle: the Lead may have written a plan without changing the Mission shell.
    void data.refresh().catch(report)
  }
  const openThreads = (createIfEmpty = false) => leaveSettings(() => leaveAutomations(() => safeInspectorAction(() => {
    setSettingsSection(null); setAutomationsOpen(false); setAutomationDirty(false); setCanvasOpen(false)
    closeInspector(); setSidebarOpen(true)
    if (createIfEmpty && !active) beginConversation()
  })))
  useEffect(installAutoHideScrollbars, [])
  const returnToThreads = useEffectEvent(() => openThreads(true))
  useEffect(() => {
    const back = () => returnToThreads()
    window.addEventListener('loom:open-threads', back)
    return () => window.removeEventListener('loom:open-threads', back)
  }, [])
  const openDestination = (destination: WorkspaceDestination) => {
    if (destination.kind === 'settings') {
      if (destination.id !== settingsSection) leaveSettings(() => openSettings(destination.id))
      return
    }
    switch (destination.id) {
      case 'threads': return openThreads()
      case 'automations': return openAutomations()
      case 'canvas': return openCanvas()
      case 'work': return openInspector()
      // These surfaces overlay the current page; opening them leaves its drafts mounted.
      case 'board': return setBoardOpen(true)
      case 'runs': return openRunSurface()
      case 'assistants': return manageAssistant(activeAgent?.agentId)
    }
  }
  const surfaceLoading = <span role="status" className="ln-loading">{t('正在加载…')}</span>
  const shortcutKey = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'
  const apps: SidebarAction[] = [
    { icon: 'home', label: railLabel('对话', 'Threads'), run: () => openThreads(true), active: !automationsOpen && !canvasOpen },
    { icon: 'people', label: t('管理助手'), run: () => manageAssistant(activeAgent?.agentId) },
    { icon: 'dashboard', label: t('协作面板'), run: () => setBoardOpen(true) },
    { icon: 'branch', label: t('运行与成果'), run: openRunSurface },
    { icon: 'canvas', label: t('无限画布'), run: openCanvas, active: canvasOpen },
    { icon: 'clock', label: railLabel('定时任务', 'Automations'), run: openAutomations, active: automationsOpen },
    { icon: 'files', label: railLabel('工作目录', 'Workspace folders'), run: () => leaveSettings(() => openSettings('workspace')) }
  ]
  if (pendingCount > 0) apps.push({ icon: 'inbox', label: t('待发送'), run: () => setPendingOpen(true), badge: pendingCount })
  if (ownerAdminPort(environment.admin)) apps.push({ icon: 'lock', label: t('用户与权限'), run: () => leaveSettings(() => openSettings('users')) })
  const canBack = historyIndex.current > 0
  const canForward = historyIndex.current < selectionHistory.current.length - 1
  const reader = artifact && currentArtifact && <Suspense fallback={surfaceLoading}>
    <ArtifactView key={JSON.stringify([artifact.selection.bundle.mission.missionId, artifact.selection.artifact.artifactId,
      artifact.selection.artifact.sha256, artifact.selection.candidate?.candidateId])}
      theme={theme} fallbackFocus={artifact.opener} selection={currentArtifact.selection} contextAvailable={currentArtifact.contextAvailable}
      focusQuote={currentArtifact.contextAvailable ? artifact.focusQuote : null}
      dock={artifact.docked ? { expanded, onExpand: () => setExpanded(value => !value), onBack: () => closeArtifact(true),
        returnOnEscape: artifact.source === 'inspector' } : undefined}
      onQuote={quote => {
        const threadId = artifact.selection.bundle.mission.threadId
        hydrateDraft(threadId)
        updateComposer({ type: 'edit', key: threadId, patch: { quote } })
        // Keep the existing transcript and draft when quoting into the already visible chat.
        const composer = artifact.docked && frameRef.current?.querySelector<HTMLTextAreaElement>('.ln-composer textarea')
        if (composer) {
          closeInspector()
          requestAnimationFrame(() => {
            if (composer.isConnected && currentClient.current === artifact.client && latestSnapshotRef.current?.thread.id === threadId) {
              composer.focus({ preventScroll: true })
            }
          })
        } else {
          setArtifactRoute(null)
          openConversationById(threadId)
        }
      }} onClose={() => closeArtifact()} onRefresh={data.refresh}/>
  </Suspense>
  const conversationActions = {
    onStartNewTask: startNewTaskFromDraft,
    dualBrainAutoRoute: Boolean(quickAskSingleAgentId && environment.client),
    onToggleProfileDrawer: toggleProfileDrawer,
    onSlashCommand: (cmd: 'new' | 'settings' | 'canvas' | 'automations' | 'work' | 'model' | 'profile') => {
      switch (cmd) {
        case 'new': return leaveAutomations(beginConversation)
        case 'settings': return leaveSettings(() => openSettings(DEFAULT_SETTINGS_SECTION))
        case 'canvas': return openCanvas()
        case 'automations': return openAutomations()
        case 'work': return openInspector()
        case 'model':
        case 'profile': return openInspector('profile')
      }
    }
  }
  const storage = settingsStorage()
  return <SharePortProvider port={environment.shares ?? null} theme={theme}><div className={`ln-app ${expanded && inspectorOpen ? 'ln-inspector-expanded' : ''}`} data-theme={theme} data-loom-frontend="native-v2">
    <BotBoard open={boardOpen} agents={data.agents} conversations={data.conversations} missions={data.missions} bundles={data.bundles} error={data.error} refresh={data.refresh} theme={theme} onClose={()=>setBoardOpen(false)} onCreate={()=>{setBoardOpen(false);manageAssistant(undefined,true)}} onDetails={row=>{setBoardOpen(false);manageAssistant(row.key,false)}} onOpen={card=>{
      // 协作面板只读：跳到工作项所在的群与任务；candidateId 只喂看板本地「已看」标记，不在这里写状态。
      setBoardOpen(false)
      if(card.threadId) openConversationById(card.threadId, card.taskId)
    }}/>
    <PendingInbox open={pendingOpen} client={environment.client} threadIds={Array.from(new Set(data.conversations.flatMap(c=>c.threadId?[c.threadId]:[])))} theme={theme} onClose={()=>setPendingOpen(false)}
      onAccepted={(threadId, commandId) => updateComposer({ type: 'consume-command', threadId, commandId })}/>
    <div className="ln-window-body">
      <section ref={frameRef} className="ln-frame" data-sidebar-open={sidebarOpen && !canvasOpen} aria-label={t('LOOM 工作空间')} inert={Boolean(settingsSection)}>
        {(workspaceStarted || !settingsSection) && (canvasOpen ? <>
          <IconButton className="ln-surface-return" icon="left" label={railLabel('返回对话', 'Back to chat')} onClick={() => openThreads(true)}/>
          <Suspense fallback={surfaceLoading}><InfiniteCanvasWorkspace environment={environment} theme={theme}
            {...({ onBackToThreads: () => openThreads(true) } as Record<string, unknown>)}/></Suspense>
        </>
        : <>{sidebarOpen && <Sidebar compactLayout={compact} firstRunThreadId={data.firstRunThreadId} agents={data.agents} items={data.conversations} selectedId={data.selectedId} loading={data.loading} groupRosters={groupRosters} hidden={data.hidden} onRestoreHidden={threadId => { void data.setHidden(threadId, false) }} onSelect={openThread} onCreate={() => leaveAutomations(beginConversation)} onCollapse={() => setSidebarOpen(false)} onEditAssistant={manageAssistant}
          theme={theme} onManageMembers={manageMembers} onReorder={data.reorderConversations}
          onRenameConversation={item => void prepareThreadAction('rename', item)}
          onHideConversation={item => void prepareThreadAction('hide', item)}
          onDeleteConversation={item => void prepareThreadAction('delete', item)}
          navigation={{
            attentionCount, apps, searchRef: searchTrigger, settingsRef: settingsTrigger, appsRef: appsTrigger,
            onWork: () => openInspector(), onSearch: () => openModal('search'), onLibrary: () => setLibraryOpen(true),
            onSettings: () => leaveSettings(() => openSettings()), onCreateAssistant: beginAssistant,
            quickAskUnavailable, onQuickAsk: opener => { if (quickAskOpen) closeQuickAsk(); else openQuickAsk(opener) },
            profile: {
              shortcutKey, cloudUser: environment.cloudPeople?.current ?? null,
              onAccount: () => leaveSettings(() => openSettings('account')),
              onSettings: () => leaveSettings(() => openSettings()), onHistory: () => openModal('history'),
              onBack: canBack ? () => navigate(-1) : undefined, onForward: canForward ? () => navigate(1) : undefined,
              onLogout: onLogout && (() => leaveSettings(() => leaveAutomations(() => safeInspectorAction(onLogout))))
            },
            updateBadge: <UpdateRailBadge snapshot={shellUpdates.snapshot} onOpen={() => leaveSettings(() => openSettings('about'))}/>,
            checklist: automationsOpen ? undefined : {
              hasWorkspaceDefault: storage !== null && readWorkspaceDefault(storage) !== null, hasMcpConnection,
              onOpenSettings: openSettings, onCreateAssistant: () => manageAssistant(undefined, true)
            }
          }}/>}{sidebarOpen && <PanelResizeHandle side="sidebar" frame={frameRef} widths={panelWidths} sidebarOpen={sidebarOpen} inspectorOpen={inspectorOpen} onResize={resizePanel}/>}
        {automationsOpen && !sidebarOpen && <IconButton className="ln-surface-return" icon="panel" label={railLabel('展开会话列表', 'Show conversations')} onClick={() => setSidebarOpen(true)}/>}
        {automationsOpen ? <Suspense fallback={surfaceLoading}><AutomationWorkspace theme={theme} environment={environment} agents={data.agents} onDirtyChange={setAutomationDirty} onOpenThread={id => openConversationById(id)}/></Suspense> : <>
        <ConversationView {...conversationActions} sidecarPreview={dualBrainSidecar.activePreview} reviewExpanded={Boolean(inspectorOpen && detail && !detail.file)} onToggleReview={toggleReview} onBatchApprove={()=>void decidePending('approve')} onBatchReject={()=>void decidePending('reject')} onOpenDelivery={showDetail} client={environment.client} onCapabilitiesChanged={onCapabilitiesChanged} firstRunThreadId={data.firstRunThreadId} item={active} agents={runtimeAgents} snapshot={data.snapshot} bundles={data.bundles} loading={data.loading} sending={sending} draft={draft.text} files={draft.files} quote={draft.quote ?? null} onRemoveQuote={() => patchDraft({ quote: null })} error={composerError?.message ?? piQuestions.error} errorDiagnostic={composerError?.diagnostic ?? null} questions={piQuestions.questions} onAnswerQuestion={piQuestions.answer} onDraft={text => patchDraft({ text })} onFiles={files => patchDraft({ files })} outgoing={visibleOutgoing} pendingConfirmationIds={pendingConfirmationIds} errorRecovery={composerError?.recovery ?? null} onRecoverFailed={recoverBlocked ? undefined : () => updateComposer({ type: 'recover', key: draftKey })} onRetryFailed={() => retryFailed(draftKey)} onSend={(recipients, explicitRetry) => { void send(recipients, explicitRetry) }} onPrompt={sendPrompt} onRetryRun={retryLastRun} onStopRun={run => { void stopRun(run) }} stoppingRunIds={stoppingRunIds} onConfigureRuntime={() => manageAssistant(activeAgent?.agentId)} onOpenRuntimeSetup={() => openSettings('runtime')} onProfile={toggleProfileDrawer} onWorkspaceManager={() => openSettings('workspace')} theme={theme} onEditAssistant={manageAssistant} onManageMembers={showMembers} onArtifact={openArtifact}
          onSourceQuote={(selection, value) => openArtifact(selection, 'chat', value)} onShowSidebar={() => setSidebarOpen(true)} sidebarHidden={!sidebarOpen} onShowWork={() => openInspector()} inspectorHidden={!inspectorOpen} onAttachment={(messageId,attachmentId) => { void openAttachment(messageId,attachmentId) }} onPreviewAttachment={previewAttachment} approvalBusy={approvalBusy} onResolveApproval={(approvalId,optionId) => { void resolveApproval(approvalId,optionId) }} onOpenTaskCitation={openTaskCitation}/>
        {showInspector && <PanelResizeHandle side="inspector" frame={frameRef} widths={panelWidths} sidebarOpen={sidebarOpen} inspectorOpen={inspectorOpen} onResize={resizePanel}/>}
        {showInspector && <Inspector key={capabilityEpoch} detail={detail} reader={readerDocked ? reader : null}
          profileTab={profileTab} onProfileTabChange={setProfileTab}
          runtimeCatalog={profileModelCatalog(runtimeCatalog?.client === environment.client ? runtimeCatalog.value : null, activeAgent?.runtimeConfiguration ?? null)}
          onRuntimeSaved={canConfigureModel ? onRuntimeSaved : undefined} onModelCatalogRetry={() => setModelCatalogEpoch(value => value + 1)}
          computerAgents={environment.workbench?.computer.agents ?? null}
          activeMembers={runtimeAgents.filter(agent => quickAskActiveMembers.some(member => member.agentId === agent.agentId))}
          isGroupConversation={quickAskActiveMembers.length > 1} onManageMembers={showMembers}
          allowNodeModeChange={Boolean(selectedThreadId && data.snapshot?.members.filter(m => m.membershipStatus === 'active').length === 1 &&
            data.snapshot.members.some(m => m.membershipStatus === 'active' && m.agentId === activeAgent?.agentId))} approvals={approvals} approvalBusy={approvalBusy} onShowReview={()=>showDetail(null)}
          onResolve={resolveApproval} onBatch={decidePending} grants={grants} onGrant={roomGrants && !roomGrants.error ? addGrant : undefined}
          onRevoke={revokeGrant} grantsError={roomGrants?.error} onReloadGrants={() => reloadGrants(v => v + 1)} onBack={()=>setRightDetail(null)} questions={piQuestions.questions} selectedTaskId={dockSelection?.threadId === (active?.threadId ?? null) ? dockSelection?.taskId ?? null : null} onTaskSelect={taskId => setDockSelection({ threadId: active?.threadId ?? null, taskId })} threadId={active?.threadId} conversationTitle={activeTitle} onCreateWork={beginWork} onConnectDevice={() => openSettings('devices')} workbench={environment.workbench} client={environment.client} theme={theme} onManageAssistant={manageAssistant} onCapabilityDirty={setCapabilityDirty} onLibrary={() => safeInspectorAction(() => { setCapabilityDirty(false); setLibraryOpen(true) })} agents={inspectorAgents} bundles={data.bundles} agent={activeAgent ? displayAgentCopy(activeAgent) : null} mode={inspectorMode} tab={tab} onTab={value => safeInspectorAction(() => { setTab(value); setCapabilityDirty(false) })} onMode={value => safeInspectorAction(() => { setInspectorMode(value); setCapabilityDirty(false) })} onClose={() => safeInspectorAction(closeInspector)} onExpand={() => setExpanded(value => !value)} expanded={expanded} onArtifact={selection => openArtifact(selection, 'inspector')} loading={data.loading} onOpenConversation={threadId => openConversationById(threadId)}/>}</>}</>)}
      </section>
    </div>
    {settingsSection && <Dialog.Root open onOpenChange={open => { if (!open) closeSettings() }}>
      <Dialog.Overlay className="ln-settings-shade"/>
      <Dialog.Content className="ln-settings-surface" tabIndex={-1} aria-describedby={undefined} data-slot="dialog"
        onOpenAutoFocus={event => {
          event.preventDefault()
          settingsSurface.current?.focus({ preventScroll: true })
        }}
        onEscapeKeyDown={event => {
          if (event.isComposing || event.keyCode === 229) { event.preventDefault(); return }
          const toggle = settingsSurface.current?.querySelector<HTMLButtonElement>('.ln-settings-toggle[aria-expanded="true"]')
          if (toggle) {
            event.preventDefault()
            settingsSurface.current?.querySelector<HTMLButtonElement>('[data-settings-dismiss]')?.click()
          }
        }}
        ref={settingsSurface} onCloseAutoFocus={event => {
          event.preventDefault()
          const opener = settingsOpener.current
          settingsOpener.current = null
          if (!document.querySelector('[role="dialog"]:not([data-state="closed"]), [role="alertdialog"]:not([data-state="closed"])')) {
            const fallback = settingsTrigger.current ?? frameRef.current?.querySelector<HTMLElement>('.ln-chat-sidebar-toggle')
            const target = opener?.isConnected && opener !== document.body ? opener : fallback
            target?.focus({ preventScroll: true })
          }
        }}>
        <Dialog.Title className="ln-sr-only">{t('设置')}</Dialog.Title>
        <Dialog.Close asChild><button type="button" className="ln-icon-button" data-testid="settings-close" aria-label={t('关闭设置')}><Icon name="close" size={17}/></button></Dialog.Close>
        <QuickAskEntriesContext.Provider value={quickAskEntries}>
          <Suspense fallback={surfaceLoading}>
            <SettingsPage key={settingsPortKey(environment.client)} section={settingsSection} onLeaveGuard={registerSettingsLeave}
              onSection={setSettingsSection} environment={environment} agents={runtimeAgents} theme={theme} onTheme={setTheme}
              threadId={selectedThreadId ?? undefined} onLogout={onLogout} onRefreshWorkspace={() => { void data.refresh().catch(report) }}
              modelAgent={settingsAgent} onRuntimeSaved={onRuntimeSaved} onManageAssistants={() => manageAssistant(activeAgent?.agentId)}
              onStartWorkspace={root => { setSettingsSection(null); beginWorkIn(root) }} onChanged={onCapabilitiesChanged}/>
          </Suspense>
        </QuickAskEntriesContext.Provider>
      </Dialog.Content>
    </Dialog.Root>}
    {(notice || data.error) && <div className="ln-notice" role="alert"><span>{notice || data.error}</span><IconButton icon="refresh" label="重试读取" onClick={() => { setNotice(null); void data.refresh().catch(report) }}/><IconButton icon="close" label="关闭提示" onClick={() => setNotice(null)}/></div>}
    {visitedPanels.studio&&<Suspense fallback={null}><AssistantStudio threadId={active?.threadId ?? undefined} onCreatedConversation={openCreatedConversation} catalogEpoch={capabilityEpoch} open={studioOpen} environment={environment} agents={runtimeAgents} onRuntimeSaved={onRuntimeSaved} initialAgentId={studioAgent} initialCreate={studioCreate} theme={theme} onClose={closeStudio} onRefresh={data.refresh} onLibrary={() => setLibraryOpen(true)} onCreateRoom={() => { setStudioOpen(false); setRoomMode('group'); setNewRoom(true) }}/></Suspense>}
    {visitedPanels.room&&<Suspense fallback={null}><RoomDialog open={newRoom} initialMode={roomMode} initialWorkspace={roomInitialWorkspace} environment={environment} agents={data.agents} initialAgentId={activeAgent?.agentId} theme={theme} onClose={() => setNewRoom(false)} onCreated={openCreatedConversation}/></Suspense>}
    {visitedPanels.members && <Suspense fallback={null}><RoomMembersDialog open={membersOpen} environment={environment} agents={runtimeAgents}
      snapshot={data.snapshot} theme={theme} onClose={() => setMembersThreadId(null)} onRefresh={data.refresh}
      onEditAssistant={agentId => { setMembersThreadId(null); manageAssistant(agentId) }}
      onQuickCreateAssistant={() => { setMembersThreadId(null); manageAssistant(undefined, true) }}
      onDeleteRoom={deleteConversation}/></Suspense>}
    {visitedPanels.library&&<Suspense fallback={null}><CapabilityLibrary open={libraryOpen} environment={environment} theme={theme} onClose={() => setLibraryOpen(false)} onChanged={onCapabilitiesChanged}/></Suspense>}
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
    {threadAction?.kind === 'delete' && <ConfirmDialog open theme={theme} busy={threadBusy} danger
      title={railLabel('删除对话？', 'Delete conversation?')}
      description={threadError || railLabel(`「${threadAction.title}」删除后无法恢复。`, `“${threadAction.title}” cannot be restored once deleted.`)}
      confirmLabel={railLabel('删除对话', 'Delete conversation')}
      onCancel={closeThreadAction} onConfirm={() => void submitThreadAction()}/>}
    <RunStatusDialog open={runSurfaceOpen} port={environment.client} bundle={selectedRunBundle} thread={data.snapshot} agents={data.agents} theme={theme}
      onRefreshWork={data.refresh}
      onClose={() => setRunSurfaceOpen(false)} onCreateWork={() => { setRunSurfaceOpen(false); beginWork() }}
      onArtifact={selection => { setRunSurfaceOpen(false); openArtifact(selection, 'run') }}/>
    <QuickAsk open={quickAskOpen} theme={theme} agents={data.agents} initialAgentId={activeAgent?.agentId ?? null} connection={environment.client}
      drafts={quickAskDrafts} onDraft={setQuickAskDraft} onClose={closeQuickAsk}
      onSubmit={({ sendNow, ...input }) => handoffQuickAsk(input, { sendNow })}
      busy={quickAskBusy} error={quickAskError} returnFocus={quickAskOpener.current}
      systemShortcut={quickAskSystemShortcut.supported ? quickAskSystemShortcut : undefined}
      floatingEntry={quickAskFloat.supported ? quickAskFloat : undefined}/>
    {!readerDocked && reader}
    <Dialog.Root open={modal !== null} onOpenChange={open => { if (!open) setModal(null) }}><Dialog.Portal><div className="ln-portal" data-theme={theme}><Dialog.Overlay className="ln-modal-backdrop ln-nested-backdrop"/><Dialog.Content className={`ln-dialog${modal === 'search' ? ' ln-search-dialog' : ''}`} aria-describedby={undefined}
      tabIndex={-1} onOpenAutoFocus={event => {
        event.preventDefault()
        const target = searchInput.current ?? event.currentTarget
        if (target instanceof HTMLElement) target.focus({ preventScroll: true })
      }} onCloseAutoFocus={event => {
        event.preventDefault()
        const target = searchOpener()
        modalOpener.current = null
        if (document.activeElement === document.body && !target?.closest('[inert]')) target?.focus({ preventScroll: true })
      }}>
      <header className={modal === 'search' ? 'ln-sr-only' : undefined}>
        <Dialog.Title>{modal === 'search' ? t('搜索') : t('会话活动')}</Dialog.Title>
        {modal === 'history' && <Dialog.Close asChild><button type="button" className="ln-icon-button" aria-label={t('关闭')}><Icon name="close"/></button></Dialog.Close>}
      </header>
      {modal === 'search' && searchResults && <WorkspaceSearch inputRef={searchInput} results={searchResults} query={query} onQuery={setQuery} onClose={() => setModal(null)}
        onDestination={openDestination} onConversation={openThread} onAssistant={manageAssistant}
        onWork={item => openInspector('work', item)} onArtifact={selection => openArtifact(selection, 'search')}/>}
      {modal === 'history' && <div className="ln-dialog-results"><RunActivityHistory runs={data.snapshot?.agentRuns ?? []} agents={data.agents} sending={sending} onRetry={retryLastRun}/></div>}
    </Dialog.Content></div></Dialog.Portal></Dialog.Root>
  </div>
  </SharePortProvider>
}
