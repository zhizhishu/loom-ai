// PiBot@6741737 web/src/BotBoard.tsx:15-24 三列结构对照；分桶事实改由 collaboration-board.ts
// 的「按工作项」只读投影给出（本组件不新增任何请求或写入路径）。
import { useEffect, useMemo, useRef, useState } from 'react'
import type { AgentProfile, ConversationItem, MissionRecord, WorkBundle } from './types'
import { botBoardBucket, botBoardTargets, botBoardWait, type BoardTarget } from './bot-board'
import { collaborationCards, type CollabBucket, type CollabCard } from './collaboration-board'
import { markViewed, readSeenIds } from './bot-board-seen'
import { SurfaceDialog } from './Controls'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { Icon } from './icons'
import { unusedLegacyPresets, visibleAssistants } from './assistant-visibility'
import { AssistantVisibilityToggle, useShowHiddenPresets } from './AssistantVisibilityToggle'
import './bot-board.css'

const columns: ReadonlyArray<{ bucket: CollabBucket; label: string }> = [
  { bucket: 'needsYou', label: '要你处理' },
  { bucket: 'working', label: '工作中' },
  { bucket: 'review', label: '待查看' }
]
/** 数据源自己持有错误（`error` prop 另行展示），刷新失败不在面板里编第二份结论。 */
const quiet = () => {}

/** 刷新信号接线：本底没有 SSE；不传 `subscribeRefresh` 时就只剩打开时一次和手动刷新。 */
export function subscribeBoardRefresh(subscribe: ((onRefresh: () => void) => () => void) | undefined, reload: () => void): () => void {
  if (!subscribe) return () => undefined
  return subscribe(reload)
}

/**
 * 「空闲 / 离线」折叠段列的是名册，所以跟着展示投影走（默认不摆从未使用的旧预置）。
 * 投影只发生在这一层：卡片里的负责人姓名仍从全量 agents 查（不复印一份名册事实）。
 */
export function boardRoster(agents: readonly AgentProfile[], showHidden: boolean): AgentProfile[] {
  return visibleAssistants(agents.filter(agent => agent.presence !== 'removed' && !agent.removedAt), showHidden)
}

/**
 * 隐藏成员的「运行需处理」卡一并压制：已经告诉用户这些预置用不上，就不该继续催他去配运行端。
 * 工作项 / Mission / 成果卡一律保留——那是工作事实，与名册投影无关。
 */
export function boardCardsFor(cards: readonly CollabCard[], agents: readonly AgentProfile[], showHidden: boolean): CollabCard[] {
  if (showHidden) return [...cards]
  const hiddenAgentIds = new Set(unusedLegacyPresets(agents).map(agent => agent.agentId))
  if (hiddenAgentIds.size === 0) return [...cards]
  return cards.filter(card => !(card.key.startsWith('runtime:') && card.ownerAgentId !== null && hiddenAgentIds.has(card.ownerAgentId)))
}

export function BotBoard({ open, agents, conversations, missions, bundles, error, refresh, subscribeRefresh, onOpen, onDetails, onClose, onCreate, theme = 'day' }: {
  open: boolean; agents: AgentProfile[]; conversations: ConversationItem[]; missions: MissionRecord[]; bundles: WorkBundle[];
  error: string | null; refresh(): Promise<void>; subscribeRefresh?: (onRefresh: () => void) => () => void;
  onOpen(card: CollabCard): void; onDetails?(row: BoardTarget): void; onClose(): void; onCreate(): void; theme?: 'day' | 'night'
}) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | CollabBucket>('all')
  // 名册投影：卡片列表跟着开关重算，「空闲 / 离线」只列可见成员。
  const { showHidden: showHiddenPresets } = useShowHiddenPresets()
  const hiddenPresetCount = useMemo(() => unusedLegacyPresets(agents.filter(agent => agent.presence !== 'removed' && !agent.removedAt)).length, [agents])
  const [seenIds, setSeenIds] = useState<ReadonlySet<string>>(() => new Set<string>())
  const [storageError, setStorageError] = useState('')
  const [updated, setUpdated] = useState('')
  const flight = useRef(false)
  const latest = useRef(refresh); latest.current = refresh
  const reload = async () => {
    if (flight.current) return
    flight.current = true
    try { await latest.current(); setUpdated(new Date().toLocaleTimeString()) }
    finally { flight.current = false }
  }
  const reloadRef = useRef(reload); reloadRef.current = reload
  // 打开面板时读一次；之后的新鲜度来自 useLoomData 的 invalidate 订阅（props 推送）。
  useEffect(() => {
    if (!open) return
    void reloadRef.current().catch(quiet)
  }, [open])
  // 「上次更新」跟随 props 变化，而不是自己轮询：没有任何事实时它是诚实的「尚无成功更新」。
  useEffect(() => {
    if (!open) return
    setUpdated(new Date().toLocaleTimeString())
  }, [open, bundles, missions])
  useEffect(() => {
    if (!open) return
    try { setSeenIds(readSeenIds()) }
    catch { setStorageError('无法读取本机查看标记；待查看状态可能不完整。') }
  }, [open])
  useEffect(() => {
    if (!open) return
    return subscribeBoardRefresh(subscribeRefresh, () => { void reloadRef.current().catch(quiet) })
  }, [open, subscribeRefresh])
  const cards = useMemo(() => boardCardsFor(collaborationCards(agents, missions, bundles, seenIds), agents, showHiddenPresets),
    [agents, missions, bundles, seenIds, showHiddenPresets])
  const rows = useMemo(() => botBoardTargets(boardRoster(agents, showHiddenPresets), conversations, missions, bundles),
    [agents, conversations, missions, bundles, showHiddenPresets])
  const seenOf = (row: BoardTarget) => (row.resultId !== undefined && seenIds.has(row.resultId) ? row.resultId : undefined)
  const otherRows = rows.filter(row => ['idle', 'offline'].includes(botBoardBucket(row, seenOf(row))))
  const idleCount = otherRows.filter(row => botBoardBucket(row, seenOf(row)) === 'idle').length
  const text = (card: CollabCard) => [card.missionTitle, card.taskTitle, card.ownerName, card.statusLabel].filter(Boolean).join(' ').toLocaleLowerCase()
  const needle = query.trim().toLocaleLowerCase()
  const visible = cards.filter(card => (filter === 'all' || card.bucket === filter) && text(card).includes(needle))
  const count = (bucket: CollabBucket) => cards.filter(card => card.bucket === bucket).length
  const openCard = (card: CollabCard) => {
    // 只有真的进了「待查看」才记已看：打开进行中的会话不该让将来的成果自动算看过。
    if (card.bucket === 'review' && card.candidateId) {
      const candidateId = card.candidateId
      try {
        markViewed(candidateId)
        setSeenIds(previous => new Set([...previous, candidateId]))
      } catch { setStorageError('查看标记未能保存；稍后可能再次显示待查看。') }
    }
    onOpen(card)
  }
  // 等待原因只来自 Core 的 activeRunWaits（`botBoardWait` 没事实就给 null，不猜）。卡片自己
  // 属于哪个 Mission，就只在那份 Mission 里找该负责人的等待；定位不到 Mission 才退回唯一候选。
  const missionOfCard = useMemo(() => {
    const byTask = new Map<string, string>()
    for (const bundle of bundles) for (const task of bundle.tasks) byTask.set(task.taskId, bundle.mission.missionId)
    return (item: CollabCard): string | null => item.taskId !== null
      ? byTask.get(item.taskId) ?? null
      : item.key.startsWith('mission:') ? item.key.slice('mission:'.length) : null
  }, [bundles])
  // 同一 Mission 的同一助手只标一处：一条等待事实不复制贴到第二张卡上。
  const markedWaits = new Set<string>()
  const waitOf = (item: CollabCard) => {
    if (item.ownerAgentId === null) return null
    const missionId = missionOfCard(item)
    const wait = botBoardWait(item.ownerAgentId, missionId === null ? missions : missions.filter(mission => mission.missionId === missionId))
    const mark = `${missionId ?? ''}@${item.ownerAgentId}`
    if (wait === null || markedWaits.has(mark)) return null
    markedWaits.add(mark)
    return wait
  }
  const card = (item: CollabCard) => {
    const wait = waitOf(item)
    return <article key={item.key} className="ln-board-card" data-bucket={item.bucket}>
      {item.reason && <span className="ln-board-reason" data-reason={item.reason}>{item.reason}</span>}
      <div className="ln-board-card-head"><span>
        <strong>{item.taskTitle ?? item.missionTitle ?? '未命名工作项'}</strong>
        {item.taskTitle && item.missionTitle && <small>{item.missionTitle}</small>}
      </span></div>
      <small>{item.ownerName ? `负责人 ${item.ownerName}` : '未指派负责人'} · {item.statusLabel}</small>
      {wait && <p className="ln-board-wait" data-wait-kind={wait.kind}><span className="ln-board-wait-label">{wait.label}</span>{wait.summary && <span className="ln-board-wait-summary" title={wait.full === wait.summary ? undefined : wait.full}>{wait.summary}</span>}</p>}
      {item.progress && <span className="ln-board-progress"><small>已完成 {item.progress.completed} / {item.progress.total} 项</small>{item.progress.current && <p>{item.progress.current}</p>}</span>}
      {item.latestArtifactTitle && <p className="ln-board-artifact">最近产物：{item.latestArtifactTitle}</p>}
      <button type="button" className="ln-board-action" disabled={!item.threadId || !!error} onClick={() => openCard(item)}>{item.bucket === 'review' ? '查看成果' : '打开会话'}</button>
    </article>
  }
  return <SurfaceDialog open={open} onClose={onClose} theme={theme} title="协作面板" description="按工作项只读投影 · 要你处理、工作中、待查看">
    <section className="ln-bot-board">
      <div className="ln-bot-board-header">
        <div className="ln-bot-board-toolbar"><button type="button" onClick={() => void reload().catch(quiet)}>刷新看板</button><button type="button" onClick={onCreate}>新建助手</button></div>
        <label className="ln-bot-board-search"><Icon name="search" size={14}/><input aria-label="搜索协作面板" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索工作项、负责人"/></label>
        <select aria-label="看板状态" value={filter} onChange={event => setFilter(event.target.value as 'all' | CollabBucket)}><option value="all">全部状态</option>{columns.map(column => <option key={column.bucket} value={column.bucket}>{column.label}</option>)}</select>
      </div>
      <p className="ln-bot-board-summary">要你处理 {count('needsYou')} · 工作中 {count('working')} · 待查看 {count('review')} · 上次更新 {updated || '尚无成功更新'}</p>
      {storageError && <p role="alert">{storageError}</p>}
      {error && <p role="alert">状态未确认：{error} · 上次更新 {updated || '尚无成功更新'}</p>}
      <div className="ln-board-columns">{columns.map(column => <section key={column.bucket} className="ln-board-column"><h3>{column.label}</h3>{visible.filter(item => item.bucket === column.bucket).map(card)}</section>)}</div>
      {!cards.length && !error && <Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name="board" size={18}/></EmptyMedia><EmptyTitle>还没有工作项</EmptyTitle><EmptyDescription>看板按要你处理、工作中、待查看投影工作项；先创建一个工作项，或新建一位助手开始协作。</EmptyDescription></EmptyHeader><EmptyContent><button type="button" onClick={onCreate}>新建助手</button></EmptyContent></Empty>}
      {!!cards.length && !visible.length && <Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name="search" size={18}/></EmptyMedia><EmptyTitle>没有匹配的工作项</EmptyTitle><EmptyDescription>换一个关键词，或清除搜索和状态筛选。</EmptyDescription></EmptyHeader><EmptyContent><button type="button" onClick={() => { setQuery(''); setFilter('all') }}>清除筛选</button></EmptyContent></Empty>}
      <details className="ln-bot-board-other"><summary>空闲 {idleCount} · 离线 {otherRows.length - idleCount}</summary>{otherRows.map(row => onDetails
        ? <button type="button" key={row.key} className="ln-board-other-row" onClick={() => onDetails(row)}><span>{row.name}</span><small>{row.status} · {row.runtimeLabel ?? '未配置'}</small></button>
        : <div key={row.key} className="ln-board-other-row"><span>{row.name}</span><small>{row.status} · {row.runtimeLabel ?? '未配置'}</small></div>)}</details>
      <AssistantVisibilityToggle hiddenCount={hiddenPresetCount}/>
    </section>
  </SurfaceDialog>
}
