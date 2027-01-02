import type { BatchDirection } from './ApprovalDockBar'
import { ApprovalDrawerPanel, type ApprovalGrant, type GrantScope } from './ApprovalDrawerPanel'
import { ChatFilePreviewDrawer } from './ChatFilePreviewDrawer'
import { ArtifactXlsxPreview } from './ArtifactXlsxPreview'
import type { ChatDeliveredFile } from './chat-file-delivery'
import type { ActionApprovalView } from '@contracts'
import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import * as Tabs from '@radix-ui/react-tabs'
import { loomLatestCandidate, type LoomDispatch } from '@contracts'
import type { ThreadClient } from '../camp-client'
import type { ComputerAgentPort, HostWorkbench } from './host-services'
import { ComposerModelPicker, type ComposerModelCatalog, type RuntimeSaved } from './ComposerModelPicker'
import type { AgentProfile, ArtifactSelection, InspectorTab, InspectorMode, LoomReview, WorkBundle, WorkControlFacts, WorkItem } from './types'
import type { PiQuestion } from './pi-questions'
import { Avatar } from './Avatar'
import { GroupAvatar } from './GroupAvatar'
import { Icon, IconButton, type IconName } from './icons'
import { AgentMarkdown } from './AgentMarkdown'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { ChoiceMenu } from './Controls'
import { WorkMap } from './WorkMap'
import { modeFor, panelFor, scopedBundles, type WorkspacePanel, type WorkspaceScope } from './workspace-panel'
import { readArtifactPreview, artifactCandidateFacts, artifactReviewKind, artifactReviewLabel, type ArtifactReviewKind } from './artifact-service'
import { summarizeAttention, type AttentionFact } from './attention'
import { ContinueAgentRunButton } from '../ContinueAgentRunButton'
import { uiAttribute, useInterfaceLanguage } from '../interface-language'
import { displayAgentName, displayAgentRole } from '../seed-copy'

const ComputerWorkspace = lazy(() => import('./ComputerWorkspace').then(module => ({ default: module.ComputerWorkspace })))

export function relativeDate(value: string): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  const days = Math.floor((Date.now() - date.getTime()) / 86400000)
  if (days < 1) return uiAttribute("今天")
  if (days === 1) return uiAttribute("昨天")
  if (days < 7) return uiAttribute("{0}天前", days)
  return date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

/**
 * 一张任务卡片上的事实：任务 + 链头候选 + 归档证据是否存在 + 验收/控制投影。
 * 全部取自同一个 Bundle，不在界面里另存一份状态。
 */
export type WorkItemFacts = WorkItem & {
  waitingForAnswer?: boolean
  /** 链头候选的证据确实在归档里（false＝候选已登记但归档还没见到） */
  hasArtifact: boolean
  reviews: readonly LoomReview[]
  control?: WorkControlFacts
}

/** `flattenWork` 之外调用时可缺省：缺省不当作「没有评审」，只是界面还没拿到那几份事实。 */
export type WorkStatusInput = WorkItem & {
  waitingForAnswer?: boolean
  hasArtifact?: boolean
  reviews?: readonly LoomReview[]
  control?: WorkControlFacts
}

const REVIEW_GROUP: Record<ArtifactReviewKind, string | null> = {
  // none / ready：成果侧没有结论，卡片沿用任务状态本身（待开始、进行中、已取消…）。
  none: null,
  preparing: "进行中",
  ready: null,
  reviewing: "进行中",
  fixing: "进行中",
  review: "等待你",
  accepted: "已完成",
  blocked: "受阻"
}
const REVIEW_ICON: Record<ArtifactReviewKind, IconName | null> = {
  none: null,
  preparing: 'progress',
  ready: null,
  reviewing: 'progress',
  fixing: 'progress',
  review: 'hand',
  accepted: 'check',
  blocked: 'blocked'
}

/**
 * 卡片状态：先看成果侧的真实结论（M7-C），只有它不下结论时才沿用任务状态本身。
 * 关键约束：助手审查还在办、或控制事实还没读到，候选的 `pending` 都不是「等你」。
 */
/** 输入已被领取、但进程在结果落账前停止的接力。Core 为防重复外部效果不会自动重放；
 * 这不是普通受阻，而是必须由 Owner 看清后决定续跑的恢复事实。 */
export function unknownRecoveryDispatch(item: WorkStatusInput): LoomDispatch | null {
  if (item.control?.status !== 'observed') return null
  // Owner 已经验收后，这条历史 unknown 只是诊断事实，不再占「等你处理」。
  if (item.candidate?.acceptanceStatus === 'accepted') return null
  const rows = item.control.snapshot.dispatches.filter(dispatch =>
    dispatch.taskId === item.task.taskId
    && dispatch.status === 'blocked'
    && dispatch.reason === 'accepted_input_outcome_unknown'
  )
  return rows.length === 0 ? null : rows[rows.length - 1]
}

export function recoveryKindLabel(kind: LoomDispatch['kind']): string {
  if (kind === 'review') return uiAttribute("独立审查")
  if (kind === 'handoff') return uiAttribute("交接")
  if (kind === 'rework') return uiAttribute("返工")
  return uiAttribute("执行")
}

export function workStatus(item: WorkStatusInput): { label: string; group: string; icon: IconName } {
  if (item.waitingForAnswer) return { label: uiAttribute("等你回答"), group: "等待你", icon: 'chat' }
  if (unknownRecoveryDispatch(item) !== null) return { label: uiAttribute("等你处理"), group: "等待你", icon: 'hand' }
  const kind = artifactReviewKind({
    // 卡片只跟链头候选：链头没有归档证据时才是「准备中」。
    hasArtifact: item.hasArtifact ?? item.candidate !== null,
    taskId: item.task.taskId,
    taskStatus: item.task.status,
    blockedReason: item.task.blockedReason,
    candidate: item.candidate,
    latest: true,
    reviews: item.reviews ?? [],
    control: item.control
  })
  const group = REVIEW_GROUP[kind] ?? null
  const icon = REVIEW_ICON[kind]
  if (group !== null && icon !== null) return { label: artifactReviewLabel(kind), group, icon }
  if (item.task.status === 'blocked') return { label: uiAttribute("受阻"), group: "受阻", icon: 'blocked' }
  if (item.task.status === 'canceled') return { label: uiAttribute("已取消"), group: "已完成", icon: 'check' }
  if (item.task.status === 'done') return { label: uiAttribute("执行已结束"), group: "已完成", icon: 'check' }
  if (item.task.status === 'in_review') return { label: uiAttribute("审查中"), group: "进行中", icon: 'progress' }
  if (item.task.assigneeAgentId && item.mission.runningAgentIds.includes(item.task.assigneeAgentId)) return { label: uiAttribute("进行中"), group: "进行中", icon: 'progress' }
  return { label: item.task.status === 'draft' ? uiAttribute("计划中") : uiAttribute("待开始"), group: "待开始", icon: 'clock' }
}

export function flattenWork(bundles: WorkBundle[], questions: readonly PiQuestion[] = []): WorkItemFacts[] {
  return bundles.flatMap(bundle => {
    const archived = new Set(bundle.artifacts.map(artifact => artifact.artifactId))
    return bundle.tasks.map(task => {
      const candidate = loomLatestCandidate(task.taskId, bundle.candidates)
      return {
        task,
        waitingForAnswer: questions.some(question => question.taskId === task.taskId && question.threadId === bundle.mission.threadId),
        mission: bundle.mission,
        candidate,
        hasArtifact: candidate !== null && candidate.evidenceIds.some(id => archived.has(id)),
        reviews: bundle.reviews,
        control: bundle.control
      }
    })
  })
}

/** 「等待你」分组的一行 → 一条注意力事实（`attention.ts` 的输入）。
 * waitingForAnswer 的行是提问（运行正等这句回答，高分）；其余是结论已交回、
 * 验收在你手里的工作。时间读链头候选的登记时间，没有候选退回任务更新时间——
 * 都是 Core 真实字段，不编时间。只挑「等待你」组：其它组不进入打扰计数。 */
export function attentionFactsFromWork(items: readonly WorkItemFacts[]): AttentionFact[] {
  return items
    .filter(item => workStatus(item).group === "等待你")
    .map(item => ({
      id: item.task.taskId,
      kind: item.waitingForAnswer ? 'question' : 'review',
      title: item.task.title,
      threadId: item.mission.threadId,
      missionId: item.mission.missionId,
      taskId: item.task.taskId,
      createdAt: item.candidate?.createdAt ?? item.task.updatedAt
    }))
}

/** 「筛选负责人」列的是名册；前端只排除已移除成员。 */
export function ownerFilterChoices(agents: readonly AgentProfile[]): AgentProfile[] {
  return agents.filter(person => !person.removedAt)
}

const PANELS: { id: WorkspacePanel; label: string; icon: IconName }[] = [
  { id: 'work', label: "工作", icon: 'board' }, { id: 'assets', label: "资产", icon: 'files' },
  { id: 'flow', label: "流程", icon: 'branch' }, { id: 'computer', label: "电脑", icon: 'computer' }
]
function ArchivedTile({client, selection}: {client?:ThreadClient; selection:ArtifactSelection}) {
  const {artifact,bundle}=selection
  const ext=artifact.relativePath.split('.').at(-1)?.toLowerCase() ?? ''
  const key=bundle.mission.missionId+':'+artifact.artifactId
  const host=useRef<HTMLSpanElement>(null)
  const [tile,setTile]=useState<{key:string;client:ThreadClient;src?:string;title?:string}|null>(null)
  useEffect(()=>{
    const node=host.current
    if (!client || !node || !/^(?:html?|png|jpe?g|gif|webp)$/.test(ext) || artifact.sizeBytes>2*1024*1024) return
    let current=true, url=''
    const read=async()=>{
      const r=await readArtifactPreview(client,bundle.mission.missionId,artifact.artifactId)
      if (!current) return
      if (r.status==='media' && r.media.kind==='image') {
        url=URL.createObjectURL(new Blob([new Uint8Array(r.media.bytes)],{type:r.media.mediaType}));setTile({key,client,src:url})
      } else if (r.status==='ready' && /^html?$/.test(ext)) {
        // An inert text facsimile: never execute archived HTML or request its external assets in the asset list.
        const title=/<(?:title|h1)\b[^>]*>([^<]{1,200})</i.exec(r.text.slice(0,32_768))?.[1]
        if (title) setTile({key,client,title})
      }
    }
    const observer=typeof IntersectionObserver==='undefined'? null:new IntersectionObserver(entries=>{
      if(entries.some(e=>e.isIntersecting)){observer?.disconnect();void read().catch(()=>{})}
    })
    if(observer) observer.observe(node);else void read().catch(()=>{})
    return ()=>{current=false;observer?.disconnect();if(url)URL.revokeObjectURL(url)}
  },[key,client,ext,artifact.sizeBytes,bundle.mission.missionId,artifact.artifactId])
  const live=tile?.key===key && tile.client===client?tile:null
  return <span ref={host} className="ln-document-icon" aria-hidden="true" style={{width:68,height:50,borderRadius:10,overflow:'hidden',flexShrink:0,background:'var(--ln-panel, #e7edf2)'}}>
    {live?.src?<img src={live.src} alt="" style={{width:'100%',height:'100%',objectFit:'cover'}}/>:live?.title?
      <span style={{display:'grid',gap:3,padding:5,fontSize:9,lineHeight:1.1,overflow:'hidden',textAlign:'left'}}><b>HTML</b>{live.title}</span>:
      <span style={{display:'grid',justifyItems:'center',fontSize:9,lineHeight:1.1}}><Icon name="file" size={18}/>{ext.toUpperCase().slice(0,7)}</span>}
  </span>
}

type Props = {
  reader?: ReactNode
  detail?:{threadId:string;file:ChatDeliveredFile|null}|null
  approvals?: readonly ActionApprovalView[]; approvalBusy?:boolean; onShowReview?():void; onBack?():void
  onResolve?(approvalId:string,optionId:string):void; onBatch?(direction: BatchDirection, actionKind?: string):void
  grants?: readonly ApprovalGrant[]; onGrant?(approval: ActionApprovalView, scope: GrantScope):void
  onRevoke?(grant: ApprovalGrant):void; grantsError?: string | null; onReloadGrants?():void
  questions?: PiQuestion[]
  agents: AgentProfile[]; bundles: WorkBundle[]; agent: AgentProfile | null; mode: InspectorMode; tab: InspectorTab
  onTab(tab: InspectorTab): void; onMode(mode: InspectorMode): void; onClose(): void; onExpand(): void; expanded: boolean
  onArtifact(selection: ArtifactSelection): void; onOpenConversation(threadId: string): void; loading: boolean
  workbench?: HostWorkbench; client?: ThreadClient; theme?: 'day' | 'night'; allowNodeModeChange?: boolean
  onManageAssistant?(agentId?: string): void; onCapabilityDirty?(dirty: boolean): void; onLibrary?(): void
  runtimeCatalog?: ComposerModelCatalog | null; onRuntimeSaved?: RuntimeSaved; onModelCatalogRetry?(): void
  computerAgents?: ComputerAgentPort | null
  activeMembers?: readonly AgentProfile[]; isGroupConversation?: boolean; onManageMembers?(): void
  profileTab?: string; onProfileTabChange?(tab: string): void
  threadId?: string | null; conversationTitle?: string; onCreateWork?(): void; onConnectDevice?(): void
  selectedTaskId?: string | null; onTaskSelect?(taskId: string | null): void
}

/** One contextual workspace: tabs change the view, never the selected conversation. */
export function Inspector({ reader, detail, approvals=[], approvalBusy=false, onShowReview, onBack, onResolve, onBatch, grants=[], onGrant, onRevoke, grantsError, onReloadGrants, agents, bundles, questions = [], agent, mode, tab, onMode, onClose, onExpand, expanded,
  onArtifact, onOpenConversation, loading, client, theme = 'day', onManageAssistant, workbench, allowNodeModeChange,
  onLibrary, runtimeCatalog, onRuntimeSaved, onModelCatalogRetry, computerAgents, activeMembers = [],
  isGroupConversation = activeMembers.length > 1, onManageMembers, profileTab, onProfileTabChange,
  threadId = null, conversationTitle, onCreateWork, onConnectDevice,
  selectedTaskId: controlledTaskId, onTaskSelect }: Props) {
  const english = useInterfaceLanguage() === 'en'
  const panel = panelFor(mode, tab)
  const ownerChoices = useMemo(() => ownerFilterChoices(agents), [agents])
  const [scope, setScope] = useState<WorkspaceScope>('conversation')
  const [query, setQuery] = useState('')
  const [owner, setOwner] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [localTaskId, setLocalTaskId] = useState<string | null>(null)
  const selectedTaskId = controlledTaskId === undefined ? localTaskId : controlledTaskId
  const setSelectedTaskId = (value: string | null) => { setLocalTaskId(value); onTaskSelect?.(value) }
  const [assetView, setAssetView] = useState<'files' | 'lineage'>('files')
  useEffect(() => { setLocalTaskId(null); setQuery(''); setOwner('') }, [threadId])
  // The profile library belongs to this conversation, even after an all-work search.
  const currentBundles = useMemo(() => mode === 'profile'
    ? bundles.filter(bundle => threadId && bundle.mission.threadId === threadId)
    : scopedBundles(bundles, threadId, scope), [bundles, threadId, scope, mode])
  const all = useMemo(() => flattenWork(currentBundles, questions), [currentBundles, questions])
  const shown = all.filter(item => (!query || `${item.task.title} ${item.task.description}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())) && (!owner || item.task.assigneeAgentId === owner))
  const selectedTask = all.find(item => item.task.taskId === selectedTaskId) ?? null
  const selectedRecovery = selectedTask === null ? null : unknownRecoveryDispatch(selectedTask)
  const [recoveryError, setRecoveryError] = useState<string | null>(null)
  const [recoverySubmitted, setRecoverySubmitted] = useState<string | null>(null)
  useEffect(() => { setRecoveryError(null); setRecoverySubmitted(null) }, [selectedTaskId])
  // Keep workspace filters, but unmount the prior surface (including remote control).
  const dockClass = `ln-inspector ln-workspace-dock${expanded ? ' is-expanded' : ''}`
  if (reader) return <aside className={dockClass} aria-label={uiAttribute('工作空间面板')}>{reader}</aside>
  const assets = currentBundles.flatMap(bundle => bundle.artifacts.map(artifact => {
    // 成果行只跟「拥有这份归档」的那个候选：历史成果仍打开它自己的归档，不跳到链头。
    const facts = artifactCandidateFacts(bundle, artifact, null)
    return { artifact, bundle, candidate: facts.candidate, reviewKind: facts.reviewKind }
  }))
  const attentionCount = summarizeAttention(attentionFactsFromWork(all)).count
  const searchable = panel === 'work' || (panel === 'assets' && assetView === 'files')
  const closeSearch = () => { setSearchOpen(false); setQuery('') }
  const changePanel = (value: WorkspacePanel) => { onMode(modeFor(value)); closeSearch() }
  const renderAssets = (onlyTask?: string) => {
    const rows = mode === 'profile' ? assets : assets.filter(selection => (!onlyTask || selection.artifact.taskId === onlyTask)
      && (!query || selection.artifact.relativePath.toLocaleLowerCase().includes(query.toLocaleLowerCase())))
    return <div className="ln-assets-list">{rows.map(selection => {
      // 成果行也读同一条规则：历史成果显示「已归档」，审查还在办时不会写成「等你」。
      const status = artifactReviewLabel(selection.reviewKind)
      const missionId = selection.bundle.mission.missionId
      return <button key={JSON.stringify([missionId, selection.artifact.artifactId])} type="button" className="ln-asset-row"
        data-mission-id={missionId} data-artifact-id={selection.artifact.artifactId} onClick={() => onArtifact(selection)}>
      <ArchivedTile client={client} selection={selection}/><span><strong>{selection.artifact.relativePath.split(/[\\/]/).pop()}</strong><small>{selection.bundle.mission.title} · {relativeDate(selection.artifact.createdAt)}{status !== '' && <> · <span data-state={selection.reviewKind}>{status}</span></>}</small></span><Icon name="right" size={14}/>
    </button>
    })}{!rows.length && <Empty className="ln-empty--dock">
      <EmptyHeader>
        <EmptyMedia variant="icon"><Icon name="files" size={18}/></EmptyMedia>
        <EmptyTitle>{query ? uiAttribute("没有匹配的成果") : uiAttribute("成果会留在这里")}</EmptyTitle>
        <EmptyDescription>{query ? uiAttribute("试试其他文件名") : uiAttribute("文档、代码和历史版本都在这里。打开文件不代表接受成果。")}</EmptyDescription>
      </EmptyHeader>
      {query ? <EmptyContent><button type="button" className="ln-text-action" onClick={() => setQuery('')}>{uiAttribute("清除搜索")}</button></EmptyContent>
        : scope === 'conversation' && threadId && <EmptyContent><button type="button" className="ln-text-action" onClick={() => { setScope('all'); setSelectedTaskId(null) }}>{uiAttribute("查看所有工作的成果")}</button></EmptyContent>}
    </Empty>}</div>
  }
  const renderWork = () => <div className="ln-work-groups">{["等待你", "进行中", "受阻", "待开始", "已完成"].map(group => {
    const rows = shown.filter(item => workStatus(item).group === group)
    if (!rows.length) return null
    // 「等待你」过注意力评分/预算（Mikka score/budget/interrupt 思想）：分数高的
    // 在前，最多露出 ATTENTION_BUDGET 条；预算外的聚合成一行「还有 N 项」，不逐
    // 条刷屏。分组标题仍写真实总数，不把收纳掉的项说成不存在。
    const attention = group === "等待你" ? summarizeAttention(attentionFactsFromWork(rows)) : null
    const visible = attention
      ? attention.surfaced.map(item => rows.find(row => row.task.taskId === item.taskId)).filter((item): item is WorkItemFacts => item !== undefined)
      : rows
    const list = <div className="ln-task-list">{visible.map(item => {
      const status = workStatus(item); const member = agents.find(person => person.agentId === item.task.assigneeAgentId)
      // 状态总是写出来：描述/阻塞原因只做补充，不能把「审查中」「返工中」「受阻」藏掉。
      const detail = item.task.blockedReason || item.task.description
      return <button className="ln-task-card" type="button" key={item.task.taskId} onClick={() => { closeSearch(); setSelectedTaskId(item.task.taskId) }}><Icon name={status.icon} size={21}/><span className="ln-task-content"><span className="ln-task-firstline"><strong>{item.task.title}</strong><time>{relativeDate(item.task.updatedAt)}</time></span><span className="ln-task-subtitle">{member && <Avatar agent={member} size={12}/>}<span>{member?.displayName || uiAttribute("未指派")} · <span data-state={status.group}>{status.label}</span>{detail ? ` · ${detail}` : ''}</span></span></span><Icon name="right" size={14}/></button>
    })}</div>
    return group === "已完成" ? <details key={group} className="ln-completed-group"><summary><span>{uiAttribute(group)}（{rows.length}）</span><i/><Icon name="right" size={13}/></summary>{list}</details>
      : <section key={group} className="ln-work-group"><h3>{uiAttribute(group)}（{rows.length}）<i/></h3>{list}{attention !== null && attention.remainder > 0 && <p className="ln-attention-rest" title={uiAttribute("优先显示最需要你处理的事，处理完会显示下一项")}>{uiAttribute("还有 {0} 项", attention.remainder)}</p>}</section>
  })}{!shown.length && <Empty className="ln-empty--dock">
    <EmptyHeader>
      <EmptyMedia variant="icon"><Icon name="board" size={18}/></EmptyMedia>
      <EmptyTitle>{loading ? uiAttribute("正在加载工作…") : query || owner ? uiAttribute("没有匹配的工作") : uiAttribute("从一个目标开始")}</EmptyTitle>
      {!loading && <EmptyDescription>{query || owner ? uiAttribute("换个关键词，或清除筛选条件")
        : scope === 'conversation' && threadId ? uiAttribute("为这段对话创建工作，就能跟进分工和成果")
        : uiAttribute("告诉助手你想完成什么，在这里跟进进度和成果")}</EmptyDescription>}
    </EmptyHeader>
    {!loading && (query || owner ? <EmptyContent>
      <button type="button" className="ln-text-action" onClick={() => { setQuery(''); setOwner('') }}>{uiAttribute("清除筛选")}</button>
    </EmptyContent> : (onCreateWork || (scope === 'conversation' && !!threadId)) && <EmptyContent>
      {onCreateWork && <button type="button" className="ln-action is-primary" onClick={onCreateWork}>{uiAttribute("创建一项工作")}</button>}
      {scope === 'conversation' && threadId && <button type="button" className="ln-text-action" onClick={() => setScope('all')}>{uiAttribute("查看所有工作")}</button>}
    </EmptyContent>)}
  </Empty>}</div>
  if (detail && detail.threadId===threadId && onBack && ((detail.file && client) || (!detail.file && onResolve && onBatch))) {
    return <aside className={dockClass} aria-label={uiAttribute('工作空间面板')}>
      <header className="ln-inspector-header"><button type="button" className="ln-text-action" onClick={onBack}><Icon name="left" size={15}/>工作空间</button>
        <IconButton icon="expand" label={expanded?'还原面板':'展开面板'} onClick={onExpand}/><IconButton icon="close" label="关闭右侧面板" onClick={onClose}/></header>
      <div className="ln-inspector-scroll">{detail.file && client?
        <ChatFilePreviewDrawer file={detail.file} client={client} threadId={detail.threadId} onClose={onBack}
          renderXlsx={(bytes,fileName)=><ArtifactXlsxPreview bytes={bytes} fileName={fileName}/>}/>:
        onResolve && onBatch && <ApprovalDrawerPanel approvals={approvals} agents={agents} busy={approvalBusy} onResolve={onResolve}
          key={detail.threadId} onBatch={onBatch} grants={grants} onGrant={onGrant} onRevoke={onRevoke} grantsError={grantsError} onReloadGrants={onReloadGrants}/>}</div>
    </aside>
  }
  if (mode === 'profile') {
    const members = activeMembers.length ? activeMembers : agent ? [agent] : []
    const title = conversationTitle || (agent ? displayAgentName(agent) : 'LOOM')
    const subtitle = agent ? displayAgentRole(agent)
      : english ? `${activeMembers.length} members collaborating` : `${activeMembers.length} 位成员协作中`
    return <aside className={dockClass} aria-label={uiAttribute('工作空间面板')}>
      <header className="ln-inspector-header">
        <button type="button" className="ln-profile-workbench" data-testid="inspector-switch-workbench" onClick={() => onMode('work')}>
          <Icon name="board" size={15}/>{english ? 'Workbench' : '工作面板'}
        </button>
        <div className="ln-inspector-header-actions">
          <IconButton icon="expand" label={expanded ? uiAttribute('还原面板') : uiAttribute('展开面板')} onClick={onExpand}/>
          <IconButton icon="close" label={uiAttribute('关闭右侧面板')} onClick={onClose}/>
        </div>
      </header>
      <div className="ln-inspector-scroll ln-profile-scroll">
        <div className="ln-profile-sheet-hero">
          {isGroupConversation && activeMembers.length > 1
            ? <GroupAvatar title={conversationTitle || (english ? 'Group chat' : '群聊')} members={activeMembers} size={76} variant="composite"/>
            : <Avatar agent={agent} name={conversationTitle || agent?.displayName || 'LOOM'} size={76} idleAnimated pokeable/>}
          <h2>{title}</h2>
          {subtitle && <p>{subtitle}</p>}
        </div>
        <Tabs.Root className="ln-profile-sheet" defaultValue="details" value={profileTab} onValueChange={onProfileTabChange}>
          <Tabs.List className="ln-profile-sheet-tabs" aria-label={title}>
            <Tabs.Trigger value="details" data-testid="profile-tab-details">{uiAttribute('详情')}</Tabs.Trigger>
            <Tabs.Trigger value="library" data-testid="profile-tab-library">{english ? 'Library' : '资料库'}</Tabs.Trigger>
            <Tabs.Trigger value="members" data-testid="profile-tab-members">{english ? 'Members' : '成员'}</Tabs.Trigger>
          </Tabs.List>
          <Tabs.Content value="details">
            {!isGroupConversation && client && agent && onRuntimeSaved && onModelCatalogRetry &&
              <section className="ln-profile-card">
                <h3>{english ? 'Model & reasoning' : '模型与思考'}</h3>
                <div className="ln-profile-model-controls">
                  <ComposerModelPicker key={JSON.stringify([threadId ?? agent.agentId, agent.agentId])} client={client} agent={agent}
                    permissions={computerAgents} catalog={runtimeCatalog ?? { status: 'loading', models: [] }} theme={theme} menuSide="bottom"
                    onSaved={onRuntimeSaved} onRetry={onModelCatalogRetry}/>
                </div>
              </section>}
            <div className="ln-profile-actions-list">
              {agent && onManageAssistant && <button type="button" onClick={() => onManageAssistant(agent.agentId)}>
                <Icon name="user"/>{english ? 'Edit avatar & persona' : '更换头像与人设指令'}<Icon name="right" size={15}/>
              </button>}
              {onLibrary && <button type="button" onClick={onLibrary}>
                <Icon name="sparkle"/>{english ? 'Skills & capability library' : '能力与技能资料库'}<Icon name="right" size={15}/>
              </button>}
              <button type="button" onClick={() => onMode('work')}>
                <Icon name="board"/>{english ? 'Open engineering workbench' : '打开工程工作台（工作 · 流程 · 电脑）'}<Icon name="right" size={15}/>
              </button>
            </div>
          </Tabs.Content>
          <Tabs.Content value="library">
            {assets.length ? renderAssets() : <Empty className="ln-empty--inline">
              <EmptyHeader><EmptyMedia variant="icon"><Icon name="files"/></EmptyMedia>
                <EmptyTitle>{english ? 'No files delivered in this chat yet' : '当前对话暂无交付资产'}</EmptyTitle>
              </EmptyHeader>
              {onLibrary && <EmptyContent><button type="button" className="ln-text-action" onClick={onLibrary}>
                {english ? 'Browse capability library' : '浏览能力资料库'}
              </button></EmptyContent>}
            </Empty>}
          </Tabs.Content>
          <Tabs.Content value="members" className="ln-profile-members">
            {members.map(member => <button type="button" key={member.agentId} disabled={!onManageAssistant}
              onClick={() => onManageAssistant?.(member.agentId)}>
              <Avatar agent={member} size={32} idleAnimated/>
              <strong>{displayAgentName(member)}</strong><small>{displayAgentRole(member)}</small>
            </button>)}
            <button type="button" className="ln-profile-add-member" data-testid="profile-add-member"
              disabled={!onManageMembers && !onCreateWork} onClick={onManageMembers ?? onCreateWork}>
              <Icon name="plus"/>{english ? 'Add member' : '添加成员'}
            </button>
          </Tabs.Content>
        </Tabs.Root>
      </div>
    </aside>
  }
  return <aside className={dockClass} aria-label={uiAttribute("工作空间面板")}>
    <header className="ln-inspector-header"><div className="ln-dock-heading"><strong title={conversationTitle}>{uiAttribute("工作空间")}</strong></div>
      <div className="ln-inspector-header-actions">{onShowReview && (grants.length > 0 || grantsError || approvals.some(a=>a.status==='pending')) &&
        <button type="button" className="ln-text-action" onClick={onShowReview}>{approvals.some(a=>a.status==='pending') ? `待审核 · ${approvals.filter(a=>a.status==='pending').length}` : grantsError ? '查看通行证' : `通行证 · ${grants.length}`}</button>}{panel === 'work' && onCreateWork && <IconButton icon="plus" label={uiAttribute("创建工作")} onClick={onCreateWork}/>}{searchable && <IconButton icon="search" label={uiAttribute("搜索工作空间")} onClick={() => {
        if (searchOpen) closeSearch()
        else { if (panel === 'work') setSelectedTaskId(null); setSearchOpen(true) }
      }}/>}<IconButton icon="expand" label={expanded ? uiAttribute("还原面板") : uiAttribute("展开面板")} onClick={onExpand}/><IconButton icon="close" label={uiAttribute("关闭右侧面板")} onClick={onClose}/></div>
    </header>
    <nav className="ln-dock-tabs" aria-label={uiAttribute("工作空间分区")} role="tablist">{PANELS.map((entry, index) => <button type="button" role="tab" id={`workspace-tab-${entry.id}`} aria-controls={`workspace-panel-${entry.id}`} aria-selected={panel === entry.id} tabIndex={panel === entry.id ? 0 : -1} key={entry.id} className={panel === entry.id ? 'is-selected' : ''}
      onClick={() => changePanel(entry.id)} onKeyDown={event => { let next = index; if (event.key === 'ArrowRight') next = (index + 1) % PANELS.length; else if (event.key === 'ArrowLeft') next = (index + PANELS.length - 1) % PANELS.length; else if (event.key === 'Home') next = 0; else if (event.key === 'End') next = PANELS.length - 1; else return; event.preventDefault(); changePanel(PANELS[next].id); document.getElementById(`workspace-tab-${PANELS[next].id}`)?.focus() }}>
      <Icon name={entry.icon} size={16}/><span>{uiAttribute(entry.label)}</span>{entry.id === 'work' && attentionCount > 0 && <i>{attentionCount}</i>}</button>)}</nav>
    {panel !== 'computer' && <div className="ln-dock-context"><ChoiceMenu className="ln-choice-trigger" label={uiAttribute("工作空间范围")} value={threadId ? scope : 'all'} onChange={value => { setScope(value as WorkspaceScope); setSelectedTaskId(null) }} theme={theme} choices={[{ value: 'conversation', label: uiAttribute("本次对话"), disabled: !threadId, description: !threadId ? uiAttribute("请先打开一个对话") : undefined }, { value: 'all', label: uiAttribute("所有工作") }]}/>
      {panel === 'work' && <ChoiceMenu className="ln-choice-trigger" label={uiAttribute("筛选负责人")} value={owner} onChange={value => { setOwner(value); setSelectedTaskId(null) }} theme={theme} choices={[{ value: '', label: uiAttribute("全部负责人") }, ...ownerChoices.map(person => ({ value: person.agentId, label: person.displayName, icon: <Avatar agent={person} size={18}/> }))]}/>}
      {panel === 'assets' && <div className="ln-dock-view-switch"><button type="button" aria-pressed={assetView === 'files'} onClick={() => setAssetView('files')}>{uiAttribute("文件")}</button><button type="button" aria-pressed={assetView === 'lineage'} onClick={() => { setAssetView('lineage'); closeSearch() }}>{uiAttribute("版本关系")}</button></div>}
    </div>}
    {selectedTask && panel !== 'computer' && <div className="ln-dock-task-context"><Icon name="board" size={13}/><span title={selectedTask.task.title}>{selectedTask.task.title}</span><IconButton icon="close" label={uiAttribute("清除关联任务")} onClick={() => setSelectedTaskId(null)}/></div>}
    {searchable && searchOpen && <div className="ln-inspector-search"><Icon name="search" size={15}/><input aria-label={uiAttribute("搜索当前工作空间")} placeholder={panel === 'assets' ? uiAttribute("查找文件…") : uiAttribute("查找工作…")} value={query} onChange={event => setQuery(event.target.value)} autoFocus/><IconButton icon="close" label={uiAttribute("关闭搜索")} onClick={closeSearch}/></div>}
    <div className="ln-inspector-scroll" role="tabpanel" id={`workspace-panel-${panel}`} aria-labelledby={`workspace-tab-${panel}`}>
      {panel === 'computer' ? (agent
        ? <><div className="ln-dock-agent"><Avatar agent={agent} size={30}/><span><strong>{agent.displayName}</strong><small>{uiAttribute("查看屏幕、手动控制和助手控制需要分别授权")}</small></span>{onManageAssistant && <button type="button" className="ln-text-action" onClick={() => onManageAssistant(agent.agentId)}>{uiAttribute("设置助手")}</button>}</div>
          <Suspense fallback={<p className="ln-native-help" role="status">{uiAttribute('正在加载…')}</p>}>
            <ComputerWorkspace workbench={workbench} client={client} agent={agent} allowNodeModeChange={allowNodeModeChange} theme={theme} onConnectDevice={onConnectDevice}/>
          </Suspense></>
        : <Empty className="ln-empty--dock"><EmptyHeader><EmptyMedia variant="icon"><Icon name="computer" size={18}/></EmptyMedia><EmptyTitle>{uiAttribute("还没有可以查看的电脑")}</EmptyTitle><EmptyDescription>{uiAttribute("选择助手后，在「设置 › 设备」里连接电脑。配对后仍需单独授权才能查看或控制屏幕。")}</EmptyDescription></EmptyHeader>{onConnectDevice && <EmptyContent><button type="button" className="ln-action" onClick={onConnectDevice}>{uiAttribute("去连接设备")}</button></EmptyContent>}</Empty>)
        : panel === 'flow' || panel === 'assets' && assetView === 'lineage' ? client ? <WorkMap bundles={currentBundles} agents={agents} client={client} onArtifact={onArtifact} onConversation={onOpenConversation} focusedTaskId={selectedTaskId} onTaskSelect={setSelectedTaskId} initialView={panel === 'assets' ? 'assets' : 'flow'} hideViewTabs onCreateWork={onCreateWork}/> : <Empty className="ln-empty--dock"><EmptyHeader><EmptyMedia variant="icon"><Icon name="branch" size={18}/></EmptyMedia><EmptyTitle>{uiAttribute("流程和成果关系会连在这里")}</EmptyTitle><EmptyDescription>{uiAttribute("当前连接暂时无法显示任务之间的关系")}</EmptyDescription></EmptyHeader>{onCreateWork && <EmptyContent><button type="button" className="ln-action" onClick={onCreateWork}>{uiAttribute("创建一项工作")}</button></EmptyContent>}</Empty>
        : panel === 'assets' ? renderAssets(selectedTaskId ?? undefined)
        : selectedTask ? <section className="ln-task-detail"><button type="button" className="ln-text-action ln-dock-back" onClick={() => setSelectedTaskId(null)}><Icon name="left" size={14}/>{uiAttribute("所有工作")}</button><h1>{selectedTask.task.title}</h1><span className="ln-detail-status"><Icon name={workStatus(selectedTask).icon} size={16}/>{workStatus(selectedTask).label}</span>{selectedRecovery && <section className="ln-recovery-notice" aria-label={uiAttribute("恢复确认")}><strong>{uiAttribute("{0}结果未知", recoveryKindLabel(selectedRecovery.kind))}</strong><p>{uiAttribute("上次操作中断，无法确认结果。为避免重复执行，LOOM 不会自动重试。")}</p><p>{uiAttribute("请先核对已有文件、待确认的成果和审查记录。继续时会沿用原来的输入，并提醒助手先检查已有成果，避免重复操作。")}</p>{selectedRecovery.agentRunId && recoverySubmitted !== selectedRecovery.dispatchId ? <ContinueAgentRunButton threadId={selectedTask.mission.threadId} agentRunId={selectedRecovery.agentRunId} actionLabel={uiAttribute("检查后继续")} onError={setRecoveryError} onApplied={() => { setRecoveryError(null); setRecoverySubmitted(selectedRecovery.dispatchId) }}/> : selectedRecovery.agentRunId ? <p className="ln-recovery-note">{uiAttribute("已请求继续，正在等待更新")}</p> : <p className="ln-inline-error">{uiAttribute("找不到上次的执行记录，暂时无法继续")}</p>}{recoveryError && <p className="ln-inline-error">{recoveryError}</p>}</section>}<AgentMarkdown text={selectedTask.task.description || uiAttribute("这项任务没有补充说明")}/>{selectedTask.task.blockedReason && <p className="ln-inline-error">{selectedTask.task.blockedReason}</p>}<h3>{uiAttribute("交付成果")}</h3>{renderAssets(selectedTask.task.taskId)}<button type="button" className="ln-text-action" onClick={() => onOpenConversation(selectedTask.mission.threadId)}><Icon name="chat" size={15}/>{uiAttribute("打开相关对话")}</button></section> : renderWork()}
    </div>
  </aside>
}
