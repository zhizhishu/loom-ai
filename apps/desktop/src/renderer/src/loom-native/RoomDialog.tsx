import './room-dialog.css'
import { createTrackedWork, newWorkAttempt, WorkCommandUnknown, WorkCommandRejected, WorkStartFailed, type ResumableWorkAttempt, type TrackedWorkDraft } from './work-service'
import { UiText, uiAttribute, useInterfaceLanguage } from '../interface-language'
import { displayAgentName, displayAgentRole } from '../seed-copy'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { BusinessEnvironment, CloudUser } from '../business-environment'
import type { AgentProfile, ThreadSnapshot } from './types'
import type { NavigationSnapshot, ThreadCreationPreflight, WorkspaceSelection } from '@contracts'
import { Avatar } from './Avatar'
import { modelShortName } from './composer-model-label'
import { Icon } from './icons'
import { readWorkspaceDefault,validateWorkspaceDefault } from './workspace-defaults'
import { ConfirmDialog, FormMessage, SurfaceDialog, UnsavedNotice, type ConfirmDialogProps } from './Controls'
import { ContextActionMenu, type ContextActionItem } from './ContextActionMenu'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { QuickNewBotForm } from './QuickNewBotForm'
import { composeGroupName } from './group-name'
import { assistantRuntimePort } from './assistant-service'
import {
  roomPort, emptyRoomDraft, roomSubmitProblem, createRoom, chooseRoomWorkspace, normalizeRoomName,
  readRoomCreationPreflight, addRoomMembers, changeRoomLead, deleteRoom, removeRoomMemberDirect, setRoomHidden,
  roomWorkspaceChoices, applyKnownWorkspace, type RoomWorkspaceChoice, type RoomDraft
} from './room-service'
import './quick-create.css'

/**
 * 「选择助手 / 邀请助手」列的是 Core 交来的名册，前端只排除已移除成员。
 * 校验与查找（`roomSubmitProblem` / `createRoom` / 负责人姓名）继续用全量 agents。
 */
export function roomPickerAgents(agents: readonly AgentProfile[]): AgentProfile[] {
  return agents.filter(agent => !agent.removedAt && agent.presence !== 'removed')
}

/** 弹窗内新建的助手先并进当前名册；父级快照包含同一位后以父级为准。 */
function mergedPeople(agents: readonly AgentProfile[], extra: readonly AgentProfile[]): AgentProfile[] {
  const base = roomPickerAgents(agents)
  const known = new Set(base.map(agent => agent.agentId))
  return [...base, ...roomPickerAgents(extra).filter(agent => !known.has(agent.agentId))]
}

/**
 * 「添加协作助手」：先取名册，再排除已经在群里的成员
 * （已在群里 = 已在用，不是名册问题）。
 */
export function addMemberChoices(agents: readonly AgentProfile[], activeAgentIds: readonly string[]): AgentProfile[] {
  const active = new Set(activeAgentIds)
  return roomPickerAgents(agents).filter(agent => !active.has(agent.agentId))
}

export const GROUP_NAME_MAX_LENGTH = 80
/** B5：群名到达 80 字上限时，在 aria-live 区域里给出这句准确提示。 */
export const GROUP_NAME_LIMIT_NOTICE = '已达 80 字上限，多出的字不会保存'
/** 计数使用已保存的输入长度（draft.name）；原生 80 字上限保持不变。 */
export function groupNameCounter(name: string | null): { shown: string; atLimit: boolean } {
  const length = (name ?? '').length
  return { shown: `${length}/${GROUP_NAME_MAX_LENGTH}`, atLimit: length >= GROUP_NAME_MAX_LENGTH }
}

const MEMBER_RUNTIME_META: Record<string, { mark: string; label: string }> = {
  'claude-code-cli': { mark: 'C', label: 'Claude' },
  'codex-cli': { mark: '◧', label: 'Codex' },
  'deepseek-harness': { mark: 'D', label: 'DSH' },
  pi: { mark: 'π', label: 'Pi' }
}

/** Existing member facts only: runtime kind plus Core readiness/presence. Missing facts stay missing. */
function memberRuntimeFacts(agent: AgentProfile | undefined): { kind: string | null; runtimeLabel: string; state: string; stateLabel: string } {
  if (!agent) return { kind: null, runtimeLabel: uiAttribute('状态未确认'), state: 'unknown', stateLabel: uiAttribute('状态未确认') }
  const kind = agent.runtimeConfiguration?.adapterKind ?? null
  const runtimeLabel = kind
    ? MEMBER_RUNTIME_META[kind]?.label ?? assistantRuntimePort(kind)?.label ?? kind
    : uiAttribute('未配置 AI 引擎')
  if (agent.presence === 'away') return { kind, runtimeLabel, state: 'away', stateLabel: uiAttribute('离开') }
  const readiness = agent.runtimeReadiness?.status
  // 内置 Pi 是随 LOOM 交付的主助手引擎：就绪与已安装都只报「内置 · 就绪」，不出现「未验证」。
  const builtinPi = kind === 'pi' && (agent.isBuiltinPiPrimary === true || assistantRuntimePort('pi')?.builtinPrimary === true)
  if (builtinPi && (readiness === 'ready' || readiness === 'installed_unverified')) {
    return { kind, runtimeLabel, state: 'ready', stateLabel: uiAttribute('内置 · 就绪') }
  }
  if (readiness === 'installed_unverified') return { kind, runtimeLabel, state: 'neutral', stateLabel: uiAttribute('已安装') }
  if (readiness === 'ready' || readiness === 'light_ready') return { kind, runtimeLabel, state: 'ready', stateLabel: uiAttribute('在线') }
  if (readiness === 'needs_attention') return { kind, runtimeLabel, state: 'attention', stateLabel: uiAttribute('需要检查') }
  if (readiness === 'runtime_not_configured' || !kind) return { kind, runtimeLabel, state: 'missing', stateLabel: uiAttribute('未设置') }
  return { kind, runtimeLabel, state: 'unknown', stateLabel: uiAttribute('状态未确认') }
}

function MemberRuntimeLine({ agent }: { agent: AgentProfile | undefined }) {
  const facts = memberRuntimeFacts(agent)
  const runtime = agent?.runtimeConfiguration
  const model = runtime && (modelShortName(runtime.model, runtime.adapterKind) ?? uiAttribute('引擎默认'))
  const meta = facts.kind ? MEMBER_RUNTIME_META[facts.kind] : undefined
  return <span className="ln-member-runtime-line">
    <span className={`ln-member-runtime-badge${facts.kind ? ` is-${facts.kind}` : ' is-missing'}`} aria-label={uiAttribute('AI 引擎：{0}', facts.runtimeLabel)}>
      {facts.kind ? <i aria-hidden="true">{meta?.mark ?? facts.kind.slice(0, 1)}</i> : <i aria-hidden="true">—</i>}
      <b>{facts.runtimeLabel}</b>
    </span>
    <em className={`ln-member-state is-${facts.state}`}>{facts.stateLabel}</em>
    {model && <small title={model}>{model}</small>}
  </span>
}

export function GroupNameField({ name, disabled, onChange }: {
  name: string | null; disabled?: boolean; onChange(value: string): void
}) {
  const counter = groupNameCounter(name)
  return <>
    <input data-dialog-initial-focus aria-label={uiAttribute('群聊名称')} placeholder={uiAttribute('不填就用成员的名字')} maxLength={GROUP_NAME_MAX_LENGTH}
      disabled={disabled} value={name ?? ''} onChange={event => onChange(event.target.value)}/>
    <small className="ln-name-count">{counter.shown}</small>
    <small className="ln-name-limit" aria-live="polite">{counter.atLimit ? GROUP_NAME_LIMIT_NOTICE : ''}</small>
  </>
}

type RoomForm = { draft: RoomDraft; changed: boolean; workspaceRevision: number }

/** A cancelled picker returns its opening draft. Compare paths as well: the host
 * may return a new selection object for the same directory. Merge into the
 * latest form unless the user explicitly changed directories in the meantime.
 * An asynchronously validated initial default must not swallow a real pick. */
export function finishRoomWorkspacePick(
  current: RoomForm, startingRevision: number, initial: WorkspaceSelection | null, selected: WorkspaceSelection | null
): RoomForm {
  if (!selected || current.workspaceRevision !== startingRevision || selected.projectPath === initial?.projectPath ||
      selected.projectPath === current.draft.workspace?.projectPath) return current
  return { changed: true, workspaceRevision: startingRevision + 1, draft: { ...current.draft, workspace: selected } }
}

export function RoomDialog({ open, environment, agents, initialAgentId, initialMode = 'group', initialWorkspace, theme = 'day', onClose, onCreated }: {
  open: boolean; environment: BusinessEnvironment; agents: AgentProfile[]; initialAgentId?: string
  initialMode?: 'assistant' | 'group' | 'work'; initialWorkspace?: WorkspaceSelection | null
  theme?: 'day' | 'night'; onClose(): void; onCreated(threadId: string): Promise<void>
}) {
  const port = useMemo(() => roomPort(environment), [environment])
  const [{ draft, changed, workspaceRevision }, setForm] = useState<RoomForm>(() => ({ draft: emptyRoomDraft(), changed: false, workspaceRevision: 0 }))
  const setDraft = (update: RoomDraft | ((previous: RoomDraft) => RoomDraft)) =>
    setForm(previous => ({ ...previous, draft: typeof update === 'function' ? update(previous.draft) : update }))
  const setChanged = (value: boolean) => setForm(previous => previous.changed === value ? previous : { ...previous, changed: value })
  const [mode, setMode] = useState<'assistant' | 'group' | 'work'>(initialMode)
  const [returnToGroup, setReturnToGroup] = useState(false)
  const [localAgents, setLocalAgents] = useState<AgentProfile[]>([])
  const [goal, setGoal] = useState('')
  const [startNow, setStartNow] = useState(false)
  const workAttempt = useRef<ResumableWorkAttempt | undefined>(undefined)
  const workStartId = useRef<string | undefined>(undefined)
  const [createdWorkThread, setCreatedWorkThread] = useState<string | null>(null)
  const [openFailed, setOpenFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [assistantBusy, setAssistantBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const [error, setError] = useState('')
  const [preflight, setPreflight] = useState<ThreadCreationPreflight | null>(null)
  const [knownWorkspaces, setKnownWorkspaces] = useState<RoomWorkspaceChoice[]>([])
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [assistantDirty, setAssistantDirty] = useState(false)
  const [creationUnknown, setCreationUnknown] = useState(false)
  const ticket = useRef(0)
  const command = useRef<{ id: string; signature: string } | null>(null)
  const people = useMemo(() => mergedPeople(agents, localAgents), [agents, localAgents])
  // 默认首位助手：显式 initialAgentId 优先，否则取 Core 名单里第一个可选的成员。
  const firstSelectable = useMemo(() => roomPickerAgents(agents)[0], [agents])
  const firstVisibleRef = useRef<AgentProfile | undefined>(undefined)
  firstVisibleRef.current = firstSelectable
  useEffect(() => {
    if (!open) return
    const generation = ++ticket.current
    // Closing a transport-unknown dialog never discards the retained command.
    // Reopening resumes the same draft/attempt, rather than silently duplicating it.
    if (creationUnknown) return () => { ticket.current++ }
    setMode(initialMode)
    setReturnToGroup(false)
    const first = agents.find(agent => agent.agentId === initialAgentId && !agent.removedAt) ?? firstVisibleRef.current
    setDraft({ ...emptyRoomDraft(), memberAgentIds: first ? [first.agentId] : [], leadAgentId: first?.agentId ?? '' })
    const preferred = initialWorkspace ?? readWorkspaceDefault(localStorage)
    setError(''); setCreationUnknown(false); setChanged(false); setAssistantDirty(false); setDiscard(false); command.current = null; setWorkspaceOpen(false)
    setGoal(''); setStartNow(false); workAttempt.current = undefined; workStartId.current = undefined; setCreatedWorkThread(null); setOpenFailed(false)
    void readRoomCreationPreflight(port).then(value => { if (generation === ticket.current) setPreflight(value) })
      .catch(cause => { if (generation === ticket.current) setError(cause instanceof Error ? cause.message : uiAttribute('暂时查不到助手状态，请重试')) })
    setKnownWorkspaces([])
    void port.request<NavigationSnapshot>('navigation.snapshot',{}).then(value => {
      if (generation !== ticket.current) return
      const known = roomWorkspaceChoices(value)
      setKnownWorkspaces(known)
      if (!preferred) return
      // 本机保存的只是偏好，不是授权：先确认它仍是已登记项目，再由 Core 重新验证。
      if (initialWorkspace == null && !known.some(choice => choice.kind === 'project' && choice.projectPath === preferred.projectPath)) return
      void validateWorkspaceDefault(<T,>(method:'workspaces.validate',params:{path:string})=>port.request<T>(method,params),preferred)
        .then(checked=>{ if(generation===ticket.current) setDraft(current=>current.workspace ? current : {...current,workspace:checked}) })
        .catch(()=>undefined)
    }).catch(() => { if (generation === ticket.current) setKnownWorkspaces([]) })
    return () => { ticket.current++ }
  }, [open, initialAgentId, initialMode, initialWorkspace?.projectPath, port])
  const selectedNames = draft.memberAgentIds.map(id => people.find(agent => agent.agentId === id)?.displayName ?? '').filter(name => name !== '')
  const distinctMembers = new Set(draft.memberAgentIds).size
  // 一位助手就是 1:1 对话，两位以上才走群聊规则；名字留空时按成员自动拼。
  const createMode = distinctMembers > 1 ? 'group' as const : 'direct' as const
  const autoName = distinctMembers > 1 ? composeGroupName(selectedNames) : selectedNames[0] ?? null
  const submission: RoomDraft = { ...draft, name: normalizeRoomName(draft.name) ?? autoName }
  const blocker = mode === 'assistant' ? null : roomSubmitProblem(submission, people, preflight, createMode)
  const blockerHint = blocker !== null && !creationUnknown ? blocker : null
  const projectChoices = useMemo(() => knownWorkspaces.filter((choice): choice is Extract<RoomWorkspaceChoice, { kind: 'project' }> => choice.kind === 'project'), [knownWorkspaces])
  const patch = (next: Partial<RoomDraft>) => {
    if (creationUnknown) return
    if (!workAttempt.current?.missionId) workAttempt.current = undefined
    setError('')
    setForm(previous => ({ changed: true, draft: { ...previous.draft, ...next },
      workspaceRevision: previous.workspaceRevision + (next.workspace !== undefined ? 1 : 0) }))
  }
  const toggle = (id: string) => {
    const members = draft.memberAgentIds.includes(id) ? draft.memberAgentIds.filter(value => value !== id) : [...draft.memberAgentIds, id]
    patch({ memberAgentIds: members, leadAgentId: members.includes(draft.leadAgentId) ? draft.leadAgentId : members[0] ?? '' })
  }
  const selectWorkspace = async () => {
    setPicking(true); setError('')
    const generation = ticket.current
    try {
      const value = await chooseRoomWorkspace(port, draft)
      if (generation === ticket.current && value !== draft) {
        setForm(previous => finishRoomWorkspacePick(previous, workspaceRevision, draft.workspace, value.workspace))
      }
    }
    catch (cause) { if (generation === ticket.current) setError(cause instanceof Error ? cause.message : uiAttribute('没能选中工作目录，请重试')) }
    finally { if (generation === ticket.current) setPicking(false) }
  }
  const openCreatedWork = async () => {
    if (!createdWorkThread || busy) return
    setBusy(true); setError(''); setOpenFailed(false)
    try { await onCreated(createdWorkThread); setChanged(false); onClose() }
    catch { setOpenFailed(true) }
    finally { setBusy(false) }
  }
  const selectMode = (next: 'assistant' | 'group' | 'work') => {
    if (creationUnknown || busy || assistantBusy) return
    setMode(next); setReturnToGroup(false); setError('')
  }
  const assistantCreated = async (agent: AgentProfile, threadId: string | null) => {
    if (returnToGroup) {
      setLocalAgents(current => current.some(item => item.agentId === agent.agentId) ? current : [...current, agent])
      setDraft(current => {
        const memberAgentIds = current.memberAgentIds.includes(agent.agentId) ? current.memberAgentIds : [...current.memberAgentIds, agent.agentId]
        return { ...current, memberAgentIds, leadAgentId: current.leadAgentId || agent.agentId }
      })
      setReturnToGroup(false); setMode('group'); setChanged(true); setAssistantDirty(false)
      // 新建后主机名册有了新成员，创建前检查要重新读一次，不能继续用打开弹窗时的旧结果。
      void readRoomCreationPreflight(port).then(setPreflight).catch(() => undefined)
      return
    }
    if (threadId !== null) await onCreated(threadId)
    setChanged(false); setAssistantDirty(false); onClose()
  }
  const submit = async () => {
    if (busy) return
    if (mode === 'work') {
      const work: TrackedWorkDraft = {
        name: draft.name ?? '', goal, memberAgentIds: draft.memberAgentIds,
        defaultLeadAgentId: draft.leadAgentId, workspace: draft.workspace
      }
      const generation = ticket.current
      setBusy(true); setError('')
      try {
        workAttempt.current ??= newWorkAttempt(work)
        if (startNow) workStartId.current ??= crypto.randomUUID()
        const result = await createTrackedWork(environment.client, work, {
          attempt: workAttempt.current, ...(startNow ? { start: { commandId: workStartId.current! } } : {})
        })
        workAttempt.current = result.attempt
        if (generation !== ticket.current) return
        setCreatedWorkThread(result.result.threadId)
        let opened = true
        try { await onCreated(result.result.threadId) } catch { opened = false }
        if (generation !== ticket.current) return
        if (!opened) { setOpenFailed(true); return }
        setChanged(false); onClose()
      } catch (cause) {
        if (generation !== ticket.current) return
        if (cause instanceof WorkCommandUnknown || cause instanceof WorkStartFailed) {
          workAttempt.current = cause.attempt
          setCreatedWorkThread(cause.attempt.threadId)
          if (cause instanceof WorkStartFailed) workStartId.current = cause.startCommandId
          setCreationUnknown(true)
          setError(uiAttribute('连接超时，请重试'))
        } else if (cause instanceof WorkCommandRejected) {
          workAttempt.current = undefined; workStartId.current = undefined; setCreationUnknown(false)
          setError(cause.message)
        } else if (!workAttempt.current?.missionId) {
          // Validation did not submit a command. The user can correct the draft.
          workAttempt.current = undefined; setCreationUnknown(false)
          setError(cause instanceof Error ? cause.message : uiAttribute('还不能确认工作是否已创建，填写的内容已保留'))
        } else {
          setCreatedWorkThread(workAttempt.current.threadId); setCreationUnknown(true)
          setError(uiAttribute('连接超时，请重试'))
        }
      } finally { if (generation === ticket.current) setBusy(false) }
      return
    }
    const problem = roomSubmitProblem(submission, people, preflight, createMode)
    if (problem !== null && !creationUnknown) { setError(problem); return }
    const signature = JSON.stringify(submission)
    if (command.current && command.current.signature !== signature) command.current = null
    command.current ??= { id: crypto.randomUUID(), signature }
    const generation = ticket.current
    setBusy(true); setError('')
    try {
      const result = await createRoom(port, submission, people, command.current.id, createMode)
      if (generation !== ticket.current) return
      await onCreated(result.threadId)
      setChanged(false); onClose()
    } catch (cause) {
      if (generation !== ticket.current) return
      const rejected = cause instanceof Error && cause.name === 'LoomCommandRejected'
      setCreationUnknown(!rejected)
      setError(rejected && cause instanceof Error ? cause.message : uiAttribute('连接超时，请重试'))
    }
    finally { if (generation === ticket.current) setBusy(false) }
  }
  const close = () => { if (busy || picking || assistantBusy) return; if (changed || assistantDirty) setDiscard(true); else onClose() }
  return <SurfaceDialog open={open} title={uiAttribute('新建')} theme={theme} onClose={close} className="ln-room-dialog">
    <div className="ln-room-content">
      <nav className="ln-segment-tabs" aria-label={uiAttribute('对话类型')} style={{ marginBottom: 20 }}>
        <button type="button" data-testid="room-mode-assistant" disabled={creationUnknown || busy || assistantBusy} className={mode === 'assistant' ? 'is-selected' : ''} onClick={() => selectMode('assistant')}>{<UiText zh={"新建助手"} />}</button>
        <button type="button" data-testid="room-mode-group" disabled={creationUnknown || busy || assistantBusy} className={mode === 'group' ? 'is-selected' : ''} onClick={() => selectMode('group')}>{<UiText zh={"新建群聊"} />}</button>
        <button type="button" data-testid="room-mode-work" disabled={creationUnknown || busy || assistantBusy} className={mode === 'work' ? 'is-selected' : ''} onClick={() => selectMode('work')}>{<UiText zh={"共同完成工作"} />}</button>
      </nav>
      {mode === 'assistant' && <QuickNewBotForm environment={environment} agents={people} theme={theme}
        openConversation={!returnToGroup}
        submitLabel={returnToGroup ? uiAttribute('创建助手') : undefined}
        onCreated={assistantCreated}
        onCancel={() => { if (returnToGroup) { setReturnToGroup(false); setMode('group') } else close() }}
        onDirtyChange={setAssistantDirty} onBusyChange={setAssistantBusy}/>}
      {mode !== 'assistant' && <>
        {mode === 'group'
          ? <label className="ln-field"><span>{<UiText zh={"群名称（可选）"} />}</span><GroupNameField name={draft.name} disabled={busy || creationUnknown} onChange={value => patch({ name: value || null })}/></label>
          : <>
            <label className="ln-field"><span>{<UiText zh={"工作名称"} />}</span><input data-dialog-initial-focus data-testid="room-work-name" aria-label={uiAttribute('工作名称')} placeholder={uiAttribute('例如：制作活动报名页')} maxLength={200} disabled={busy || creationUnknown} value={draft.name ?? ''} onChange={event => patch({ name: event.target.value || null })}/></label>
            <label className="ln-field"><span>{<UiText zh={"想要什么结果？"} />}</span><textarea data-testid="room-work-goal" aria-label={uiAttribute('工作目标')} rows={4} maxLength={12000} placeholder={uiAttribute('例如：手机上能填写报名表，提交后显示确认信息')} disabled={busy || creationUnknown} value={goal} onChange={event => { setGoal(event.target.value); setChanged(true); setError(''); if (!creationUnknown) workAttempt.current = undefined }}/></label>
          </>}
        <div className="ln-panel-title"><h3>{<UiText zh={"邀请助手"} />}</h3><small>{uiAttribute('已选 {0} 位', draft.memberAgentIds.length)}</small></div>
        {people.length > 0
          ? <div className="ln-room-people" role="group" aria-label={uiAttribute('邀请助手')}>{people.map(agent => <label className="ln-room-person" key={agent.agentId}><input type="checkbox" name="room-members" checked={draft.memberAgentIds.includes(agent.agentId)} onChange={() => toggle(agent.agentId)} disabled={busy || creationUnknown}/><Avatar agent={agent} size={32}/><span className="ln-member-copy"><strong>{displayAgentName(agent)}</strong><small>{displayAgentRole(agent) || uiAttribute('助手')}</small><MemberRuntimeLine agent={agent}/></span>{draft.leadAgentId === agent.agentId && <span className="ln-room-lead-badge">{<UiText zh={"主答"} />}</span>}</label>)}</div>
          : <Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name="chat" size={18}/></EmptyMedia><EmptyTitle>{<UiText zh={"还没有可选的助手"} />}</EmptyTitle><EmptyDescription>{<UiText zh={"先新建一位助手，再邀请它加入"} />}</EmptyDescription></EmptyHeader><EmptyContent><button type="button" className="ln-action" onClick={() => { setReturnToGroup(true); setMode('assistant'); setError('') }}>{<UiText zh={"新建助手"} />}</button></EmptyContent></Empty>}
        {people.length > 0 && <button type="button" className="ln-qc-add" disabled={busy || creationUnknown} onClick={() => { setReturnToGroup(true); setMode('assistant'); setError('') }}><Icon name="plus" size={14}/><span>{<UiText zh={"新建助手"} />}</span></button>}
        {blockerHint === null && distinctMembers > 1 && <p className="ln-native-help">{<UiText zh={"先选的助手负责回复，也可以用 @名字 指定其他助手"} />}</p>}
        <div className="ln-qc-workspace">
          <p className="ln-qc-workspace-line"><span>{uiAttribute('工作目录：{0}', draft.workspace?.name || uiAttribute('LOOM 自带目录'))}</span>
            <button type="button" className="ln-text-action" aria-expanded={workspaceOpen} disabled={picking || busy || creationUnknown} onClick={() => setWorkspaceOpen(value => !value)}>{picking ? <UiText zh={"选择中…"} /> : <UiText zh={"更换"} />}</button>
          </p>
          {workspaceOpen && <div className="ln-qc-workspace-menu">
            {projectChoices.length > 0 && <div className="ln-qc-projects" role="group" aria-label={uiAttribute('已有项目')}>
              {projectChoices.map(choice => <button type="button" key={choice.projectKey}
                aria-pressed={draft.workspace?.projectPath === choice.projectPath}
                className={`ln-qc-project${draft.workspace?.projectPath === choice.projectPath ? ' is-selected' : ''}`}
                disabled={busy || creationUnknown || picking}
                onClick={() => { patch({ workspace: applyKnownWorkspace(draft, choice).workspace }); setWorkspaceOpen(false) }}>
                <Icon name="files" size={14}/><span>{choice.name}</span>
              </button>)}
            </div>}
            <div className="ln-qc-workspace-menu-actions">
              <button type="button" className="ln-action" data-testid="room-browse-workspace" disabled={picking || busy || creationUnknown} onClick={() => { void selectWorkspace() }}>{picking ? <UiText zh={"选择中…"} /> : <UiText zh={"浏览目录"} />}</button>
              {draft.workspace && <button type="button" className="ln-text-action" disabled={busy || creationUnknown} onClick={() => { patch({ workspace: null }); setWorkspaceOpen(false) }}>{<UiText zh={"恢复默认"} />}</button>}
            </div>
          </div>}
        </div>
        {error && !creationUnknown && <FormMessage error>{error}</FormMessage>}
        {mode === 'work' && <label className="ln-work-start-choice">
          <span><strong><UiText zh="创建后开始执行"/></strong></span>
          <span className="ln-toggle">
            <input type="checkbox" className="sr-only" role="switch" aria-label={uiAttribute('创建后开始执行')}
              checked={startNow} aria-checked={startNow} disabled={busy || creationUnknown}
              onChange={event => { setStartNow(event.target.checked); setChanged(true) }}/>
            <i aria-hidden="true"/>
          </span>
        </label>}
        {creationUnknown && <FormMessage error>{error || uiAttribute('连接超时，请重试')}</FormMessage>}
        {openFailed && <FormMessage error>{<UiText zh={"工作已创建，暂时打不开，请重试"} />}</FormMessage>}
        {createdWorkThread && <button type="button" className="ln-action" disabled={busy} onClick={() => { void openCreatedWork() }}>{<UiText zh={"打开这项工作"} />}</button>}
        {blockerHint !== null && <p className="ln-native-help" id="ln-room-blocker">{blockerHint}</p>}
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" disabled={busy || picking || assistantBusy} onClick={close}><UiText zh="取消"/></button>
          <button type="button" className="ln-action is-primary" data-testid="room-submit" disabled={busy || picking || (blocker !== null && !creationUnknown)} aria-describedby={blockerHint !== null ? 'ln-room-blocker' : undefined} onClick={() => { void submit() }}>{busy ? <UiText zh={"创建中…"} /> : creationUnknown ? <UiText zh={"重试"} /> : mode === 'work' ? (startNow ? <UiText zh={"创建并开始"} /> : <UiText zh={"创建工作"} />) : createMode === 'group' ? <UiText zh={"创建群聊"} /> : <UiText zh={"开始对话"} />}</button>
        </footer>
      </>}
    </div>
    {discard && <UnsavedNotice theme={theme} onKeep={() => setDiscard(false)} onDiscard={() => { setChanged(false); setAssistantDirty(false); onClose() }}/>}
  </SurfaceDialog>
}

export type CloudPeopleRow = { user: CloudUser; inCamp: boolean }

/** Web 边界模拟多租户：把 Host 声明的云用户按群成员关系分「已在群 / 可拉入」两区，纯函数便于测试。 */
export function cloudPeopleRows(users: readonly CloudUser[], memberUserIds: readonly string[]): CloudPeopleRow[] {
  const members = new Set(memberUserIds)
  return users.map(user => ({ user, inCamp: members.has(user.id) }))
}

function RoomMemberRow({ className, name, theme, items, disabled, children, actions }: {
  className: string; name: string; theme: 'day' | 'night'; items: ContextActionItem[]
  disabled: boolean; children: ReactNode; actions: ReactNode
}) {
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null)
  const showMenu = items.length > 0
  return <div className={className} onContextMenu={event => {
    if (event.defaultPrevented || !showMenu || disabled) return
    event.preventDefault()
    setAnchor({ x: event.clientX, y: event.clientY })
  }}>
    {children}
    <div className="ln-member-row-actions">
      {actions}
      {showMenu && <button type="button" className="ln-icon-button ln-room-more" disabled={disabled}
        aria-label={uiAttribute('更多操作') + ' · ' + name} aria-haspopup="menu" aria-expanded={!!anchor}
        onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect()
          setAnchor({ x: rect.left, y: rect.bottom })
        }}><Icon name="more"/></button>}
    </div>
    {showMenu && anchor && <ContextActionMenu open={!disabled} anchor={anchor} theme={theme} title={name}
      items={items} onClose={() => setAnchor(null)}/>}
  </div>
}

/** Host 返回的成员列表是唯一依据，不给所有者提供移出入口。 */
export function CloudPeopleSection({ users, memberUserIds, busyUserId, disabled, error, onPullIn, onRemove, theme = 'day' }: {
  users: readonly CloudUser[]; memberUserIds: readonly string[]; busyUserId: string | null
  disabled?: boolean; error?: string; onPullIn(userId: string): void
  onRemove?(userId: string): void; theme?: 'day' | 'night'
}) {
  const rows = cloudPeopleRows(users, memberUserIds)
  const locked = !!disabled || busyUserId !== null
  return <section data-cloud-people aria-label={uiAttribute('人员')}>
    <div className="ln-panel-title"><h3>{uiAttribute('人员')}</h3><small>{uiAttribute('来自服务端，不参与助手分工')}</small></div>
    <div className="ln-room-people">
      {rows.map(({ user, inCamp }) => {
        const remove = inCamp && onRemove && user.role !== 'owner' ? () => onRemove(user.id) : null
        return <RoomMemberRow className="ln-room-person" key={user.id} theme={theme} name={user.displayName}
          disabled={locked} items={remove ? [{ id: 'remove', label: uiAttribute('移出群聊'), danger: true, onSelect: remove }] : []}
          actions={!inCamp && <button type="button" className="ln-action" disabled={locked}
            onClick={() => onPullIn(user.id)}>{uiAttribute(busyUserId === user.id ? '拉入中…' : '拉入群聊')}</button>}>
          <Avatar name={user.displayName} size={28}/>
          <span className="ln-member-copy"><strong>{user.displayName}</strong><small>{uiAttribute(inCamp ? '已在群聊' : user.role === 'owner' ? '所有者' : '成员')}</small></span>
        </RoomMemberRow>
      })}
    </div>
    {error && <FormMessage error>{error}</FormMessage>}
  </section>
}

type RoomConfirmation = Pick<ConfirmDialogProps, 'title' | 'description' | 'danger' | 'confirmLabel' | 'onConfirm'>

export function RoomMembersDialog({
  open, environment, agents, snapshot, theme = 'day', onClose, onRefresh, onEditAssistant, onDeleteRoom, onQuickCreateAssistant
}: {
  open: boolean; environment: BusinessEnvironment; agents: AgentProfile[]; snapshot: ThreadSnapshot | null
  theme?: 'day' | 'night'; onClose(): void; onRefresh(): Promise<void>
  onEditAssistant?(agentId: string): void
  onDeleteRoom?(threadId: string, expectedVersion: number): Promise<void>
  onQuickCreateAssistant?(): void
}) {
  const port = useMemo(() => roomPort(environment), [environment])
  const english = useInterfaceLanguage() === 'en'
  const [selected, setSelected] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirmation, setConfirmation] = useState<RoomConfirmation | null>(null)
  const cloud = environment.cloudPeople ?? null
  const cloudOwner = cloud?.current?.role === 'owner'
  const [cloudPeople, setCloudPeople] = useState<CloudUser[] | null>(null)
  const [cloudMemberIds, setCloudMemberIds] = useState<string[] | null>(null)
  const [cloudBusy, setCloudBusy] = useState<string | null>(null)
  const [cloudError, setCloudError] = useState('')
  const cloudTicket = useRef(0)
  useEffect(() => { setSelected([]); setError(''); setNotice('') }, [open, snapshot?.thread.id])
  useEffect(() => { setConfirmation(null) }, [open, snapshot?.thread.id, snapshot?.thread.membershipGeneration, snapshot?.thread.defaultLeadAgentId])
  useEffect(() => {
    if (!open || !cloudOwner || !cloud) return
    const generation = ++cloudTicket.current
    setCloudPeople(null); setCloudMemberIds(null); setCloudBusy(null); setCloudError('')
    const campId = snapshot?.thread.id
    if (!campId) return
    void Promise.all([cloud.users(), cloud.campMembers(campId)]).then(([users, memberIds]) => {
      if (generation !== cloudTicket.current) return
      setCloudPeople(users); setCloudMemberIds(memberIds)
    }).catch(() => { if (generation === cloudTicket.current) { setCloudPeople(null); setCloudMemberIds(null) } })
    return () => { cloudTicket.current++ }
  }, [open, cloudOwner, cloud, snapshot?.thread.id])
  if (!snapshot) return null
  const active = snapshot.members.filter(member => member.membershipStatus === 'active')
  const available = addMemberChoices(agents, active.map(member => member.agentId))
  const { id: threadId, version: expectedVersion, title } = snapshot.thread
  const locked = busy || cloudBusy !== null
  const run = async (action: () => Promise<void>, fallback: string) => {
    if (locked) return
    setBusy(true); setError(''); setNotice('')
    try { await action() }
    catch (cause) { setError(cause instanceof Error ? cause.message : fallback) }
    finally { setBusy(false); setConfirmation(null) }
  }
  const lead = (successorAgentId: string) => run(async () => {
    await changeRoomLead(port, { threadId, successorAgentId, expectedVersion })
    await onRefresh()
  }, uiAttribute('还不能确认是否已更换协调助手，请刷新后查看'))
  const add = () => run(async () => {
    const outcome = await addRoomMembers(port, { threadId, agentIds: selected, membershipGeneration: snapshot.thread.membershipGeneration })
    await onRefresh(); setSelected([])
    if (outcome.failures.length) setError(outcome.failures.map(item => `${agents.find(agent => agent.agentId === item.agentId)?.displayName || item.agentId}：${item.message}`).join('；'))
    else if (outcome.addedAgentIds.length) setNotice(uiAttribute('助手已加入群聊，不会自动接手任务'))
  }, uiAttribute('还不能确认是否已加入，请刷新成员列表'))
  const remove = (agentId: string, successorAgentId?: string) => run(async () => {
    const outcome = await removeRoomMemberDirect(port, { threadId, agentId, expectedVersion, successorAgentId })
    await onRefresh()
    if (outcome.removedAgentIds.length) setNotice(uiAttribute('已移出群聊，之后可以重新邀请'))
    if (outcome.failures.length) setError(outcome.failures.map(item => item.message).join('；'))
  }, uiAttribute('还不能确认是否已移出，请刷新成员列表'))
  const hideLabel = english ? 'Hide conversation' : '隐藏对话'
  const deleteLabel = english ? 'Delete conversation' : '删除对话'
  const askHide = () => setConfirmation({
    title: hideLabel, confirmLabel: uiAttribute('确认隐藏'),
    description: uiAttribute('隐藏群聊「{0}」？成员和消息都会保留，之后可以在「已隐藏」里恢复。', title),
    onConfirm: () => void run(async () => {
      await setRoomHidden(port, { threadId, hidden: true })
      await onRefresh()
      onClose()
    }, uiAttribute('还不能确认是否已隐藏，请刷新会话列表'))
  })
  const askDelete = () => setConfirmation({
    title: uiAttribute('删除对话？'), confirmLabel: deleteLabel, danger: true,
    description: english ? `Delete “${title}” and its messages? This can’t be undone.` : `「${title}」和聊天记录会一起删除，无法恢复。`,
    onConfirm: () => void run(async () => {
      if (onDeleteRoom) await onDeleteRoom(threadId, expectedVersion)
      else {
        await deleteRoom(port, { threadId, expectedVersion })
        await onRefresh()
      }
      onClose()
    }, uiAttribute('删除未完成，请重试。'))
  })
  const changeCloudMember = async (userId: string, addPerson: boolean) => {
    if (!cloud || !cloudOwner || locked) return
    const ticket = cloudTicket.current
    setCloudBusy(userId); setCloudError('')
    try {
      const ids = addPerson ? await cloud.addCampMember(threadId, userId) : await cloud.removeCampMember(threadId, userId)
      if (ticket === cloudTicket.current) setCloudMemberIds(ids)
    } catch (cause) {
      if (ticket === cloudTicket.current) setCloudError(cause instanceof Error ? cause.message :
        addPerson ? uiAttribute('没能把成员加入群聊，请重试') : uiAttribute('没能把成员移出群聊，请重试'))
    } finally {
      if (ticket === cloudTicket.current) { setCloudBusy(null); setConfirmation(null) }
    }
  }
  const askRemovePerson = (userId: string) => {
    const user = cloudPeople?.find(person => person.id === userId)
    if (!user || user.role === 'owner') return
    setConfirmation({
      title: uiAttribute('移出人员'), confirmLabel: uiAttribute('确认移出'), danger: true,
      description: uiAttribute('将「{0}」移出群聊？账号会保留，但不再收到群消息，之后可以重新加入。', user.displayName),
      onConfirm: () => void changeCloudMember(userId, false)
    })
  }

  const leadMember = active.find(member => member.agentId === snapshot.thread.defaultLeadAgentId)
  const collaborators = active.filter(member => member !== leadMember)
  type Member = (typeof active)[number]
  const canLead = (member: Member) => member.profilePresence === 'present' && !member.leaveRequestedAt
  const nextLead = collaborators.find(canLead)
  const noLeadHint = english ? 'No other assistant can take over yet.' : '暂时没有其他助手能接任'
  const lastHint = english ? 'Keep at least one assistant. You can hide or delete the conversation instead.' : '群里至少留 1 位助手，想结束可隐藏或删除对话'
  const activeRow = (member: Member) => {
    const { agentId } = member
    const agent = agents.find(row => row.agentId === agentId)
    const name = displayAgentName(agent) || member.displayName
    const isLead = member === leadMember
    const successor = isLead ? nextLead : undefined
    const successorName = successor && (displayAgentName(agents.find(a => a.agentId === successor.agentId)) || successor.displayName)
    const blocked = active.length === 1 || (isLead && !successor)
    const askRemove = () => setConfirmation({
      title: uiAttribute('移出成员'), confirmLabel: uiAttribute('确认移出'), danger: true,
      description: successorName
        ? english ? `Remove “${name}” from this chat? “${successorName}” will take over as lead.` :
          `将「${name}」移出群聊？移出后将由「${successorName}」自动接任协调助手。`
        : uiAttribute('将「{0}」移出群聊？这位助手将不再收到群消息，之后可以重新邀请。', name),
      onConfirm: () => void remove(agentId, successor?.agentId)
    })
    const items: ContextActionItem[] = []
    if (onEditAssistant) items.push({ id: 'edit', icon: 'settings', label: english ? 'Open assistant settings' : '打开助手设置', onSelect: () => onEditAssistant(agentId) })
    if (!isLead) items.push({ id: 'lead', icon: 'user', label: uiAttribute('设为协调助手'), disabled: !canLead(member), onSelect: () => void lead(agentId) })
    items.push({ id: 'remove', icon: 'minus', label: uiAttribute('移出群聊'), danger: true, disabled: blocked, separatorBefore: items.length > 0, onSelect: askRemove })
    return <RoomMemberRow key={agentId} className="ln-member-row" name={name} theme={theme} items={items} disabled={locked}
      actions={<>
        {isLead && <span className="ln-room-lead-badge">{uiAttribute('协调助手')}</span>}
        <button type="button" className="ln-text-action" disabled={locked || blocked}
          title={blocked ? (active.length === 1 ? lastHint : noLeadHint) : undefined}
          onClick={askRemove}>{uiAttribute('移出')}</button>
      </>}>
      <Avatar agent={agent} name={member.displayName} size={34}/>
      <span className="ln-member-copy"><strong>{name}</strong><small>{displayAgentRole(agent) || uiAttribute(isLead ? '协调助手' : '协作助手')}</small><MemberRuntimeLine agent={agent}/></span>
    </RoomMemberRow>
  }
  return <SurfaceDialog open={open} title={uiAttribute('群聊成员')} description={uiAttribute('协调助手负责主答，也可以用 @名字 请其他助手回复')}
    theme={theme} onClose={() => { if (!locked && !confirmation) onClose() }} className="ln-room-dialog">
    <div className="ln-room-content">
      <section className="ln-member-group" aria-label={uiAttribute('当前成员')}>
        <div className="ln-panel-title"><h3>{uiAttribute('当前成员')}</h3><small>{uiAttribute("{0} 位助手", active.length)}</small></div>
        <div className="ln-room-summary">
          {leadMember && activeRow(leadMember)}
          {collaborators.length > 0 && <div className="ln-member-subhead">{uiAttribute('协作助手')}</div>}
          {collaborators.map(activeRow)}
        </div>
        {active.length === 1 && <p className="ln-native-help">{lastHint}</p>}
      </section>
      <div className="ln-workspace-choice"><Icon name="files" size={22}/><span><strong>{uiAttribute('工作目录')}</strong><small>{snapshot.thread.projectPath || uiAttribute('LOOM 自带目录')}</small></span></div>
      {available.length > 0 ? <>
        <div className="ln-panel-title"><h3>{uiAttribute('添加协作助手')}</h3><small>{uiAttribute('加入后不会自动发消息')}</small></div>
        <div className="ln-room-people" role="group" aria-label={uiAttribute('添加协作助手')}>
          {available.map((agent, index) => <label className="ln-room-person" key={agent.agentId}>
            <input type="checkbox" data-dialog-initial-focus={index === 0 ? true : undefined} checked={selected.includes(agent.agentId)} disabled={locked}
              onChange={() => setSelected(current => current.includes(agent.agentId) ? current.filter(id => id !== agent.agentId) : [...current, agent.agentId])}/>
            <Avatar agent={agent} size={28}/>
            <span className="ln-member-copy"><strong>{displayAgentName(agent)}</strong><small>{displayAgentRole(agent) || uiAttribute('助手')}</small><MemberRuntimeLine agent={agent}/></span>
          </label>)}
        </div>
      </> : <div className="ln-members-quick-add">
        <small>{uiAttribute('可用的助手都在群里了')}</small>
        {onQuickCreateAssistant && <button type="button" data-dialog-initial-focus className="ln-text-action" disabled={locked} onClick={onQuickCreateAssistant}>
          <Icon name="plus" size={14}/>{uiAttribute('新建助手')}
        </button>}
      </div>}
      {cloudOwner && cloudPeople !== null && cloudMemberIds !== null && <CloudPeopleSection theme={theme} users={cloudPeople}
        memberUserIds={cloudMemberIds} busyUserId={cloudBusy} disabled={busy} error={cloudError}
        onPullIn={userId => void changeCloudMember(userId, true)} onRemove={askRemovePerson}/>}
      {notice && <FormMessage>{notice}</FormMessage>}
      {error && <FormMessage error>{error}</FormMessage>}
      <footer className="ln-form-actions ln-room-actions">
        <button type="button" className="ln-text-action" disabled={locked} onClick={askHide}>{hideLabel}</button>
        <button type="button" className="ln-action is-danger" disabled={locked} onClick={askDelete}>{deleteLabel}</button>
        <button type="button" className="ln-action" disabled={locked} onClick={onClose}>{uiAttribute('取消')}</button>
        {available.length > 0 && <button type="button" className="ln-action is-primary" disabled={locked || !selected.length}
          onClick={() => void add()}>{busy ? uiAttribute('更新中…') : uiAttribute('添加到群聊')}</button>}
      </footer>
    </div>
    {confirmation && <ConfirmDialog {...confirmation} open={open} theme={theme} busy={locked} onCancel={() => setConfirmation(null)}/>}
  </SurfaceDialog>
}
