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
import { useInterfaceLanguage, useUiText } from '../interface-language'
import { readErrorMessage } from '../error-message'
import './bot-board.css'

const columns: ReadonlyArray<{ bucket: CollabBucket; label: string; icon: 'hand' | 'progress' | 'check' }> = [
  { bucket: 'needsYou', label: '要你处理', icon: 'hand' },
  { bucket: 'working', label: '工作中', icon: 'progress' },
  { bucket: 'review', label: '待查看', icon: 'check' }
]
/** 刷新信号接线：本底没有 SSE；不传 `subscribeRefresh` 时就只剩打开时一次和手动刷新。 */
export function subscribeBoardRefresh(subscribe: ((onRefresh: () => void) => () => void) | undefined, reload: () => void): () => void {
  if (!subscribe) return () => undefined
  return subscribe(reload)
}

/**
 * 「空闲 / 离线」折叠段列的是名册；前端只排除已移除的成员，不做第二层展示投影。
 */
export function boardRoster(agents: readonly AgentProfile[]): AgentProfile[] {
  return agents.filter(agent => agent.presence !== 'removed' && !agent.removedAt)
}

export function BotBoard({ open, agents, conversations, missions, bundles, error, refresh, subscribeRefresh, onOpen, onDetails, onClose, onCreate, theme = 'day' }: {
  open: boolean; agents: AgentProfile[]; conversations: ConversationItem[]; missions: MissionRecord[]; bundles: WorkBundle[];
  error: string | null; refresh(): Promise<void>; subscribeRefresh?: (onRefresh: () => void) => () => void;
  onOpen(card: CollabCard): void; onDetails?(row: BoardTarget): void; onClose(): void; onCreate(): void; theme?: 'day' | 'night'
}) {
  const t = useUiText()
  const interfaceLanguage = useInterfaceLanguage()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<'all' | CollabBucket>('all')
  const [seenIds, setSeenIds] = useState<ReadonlySet<string>>(() => new Set<string>())
  const [storageError, setStorageError] = useState<'read' | 'write' | null>(null)
  const [updated, setUpdated] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState('')
  const [completedAt, setCompletedAt] = useState('')
  const recorded = useRef('')
  const problem = error || refreshError
  const flight = useRef(false)
  const latest = useRef(refresh); latest.current = refresh
  const reload = async () => {
    if (flight.current) return
    flight.current = true
    setRefreshing(true)
    setRefreshError('')
    try { await latest.current(); setCompletedAt(new Date().toISOString()) }
    catch (cause) { setRefreshError(readErrorMessage(cause, t('刷新失败'))) }
    finally { flight.current = false; setRefreshing(false) }
  }
  const reloadRef = useRef(reload); reloadRef.current = reload
  // 打开面板时读一次；之后的新鲜度来自 useLoomData 的 invalidate 订阅（props 推送）。
  useEffect(() => {
    if (!open) return
    void reloadRef.current()
  }, [open])
  // A resolved refresh can still publish a partial-read error through props.
  useEffect(() => {
    if (!completedAt || recorded.current === completedAt || refreshing) return
    recorded.current = completedAt
    if (!problem) setUpdated(new Date(completedAt).toLocaleTimeString())
  }, [completedAt, problem, refreshing])
  useEffect(() => {
    if (!open) return
    try { setSeenIds(readSeenIds()); setStorageError(null) }
    catch { setStorageError('read') }
  }, [open])
  useEffect(() => {
    if (!open) return
    return subscribeBoardRefresh(subscribeRefresh, () => { void reloadRef.current() })
  }, [open, subscribeRefresh])
  const cards = useMemo(() => collaborationCards(agents, missions, bundles, seenIds),
    [agents, missions, bundles, seenIds, interfaceLanguage])
  const rows = useMemo(() => botBoardTargets(boardRoster(agents), conversations, missions, bundles),
    [agents, conversations, missions, bundles, interfaceLanguage])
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
      } catch { setStorageError('write') }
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
    const unavailable = !item.threadId ? t('这项工作没有关联会话。') : null
    return <article key={item.key} className="ln-board-card" data-bucket={item.bucket}>
      {item.reason && <span className="ln-board-reason" data-reason={item.reason}>{t(item.reason)}</span>}
      <div className="ln-board-card-head"><span>
        <strong>{item.taskTitle ?? item.missionTitle ?? t('未命名工作项')}</strong>
        {item.taskTitle && item.missionTitle && <small>{item.missionTitle}</small>}
      </span></div>
      <small>{item.ownerName ? t('负责人 {0}',item.ownerName) : t('未指派负责人')} · {t(item.statusLabel)}</small>
      {wait && <p className="ln-board-wait" data-wait-kind={wait.kind}><span className="ln-board-wait-label">{t(wait.label)}</span>{wait.summary && <span className="ln-board-wait-summary" title={wait.full === wait.summary ? undefined : wait.full}>{wait.summary}</span>}</p>}
      {item.progress && <span className="ln-board-progress"><small>{t('已完成 {0} / {1} 项',item.progress.completed,item.progress.total)}</small>{item.progress.current && <p>{item.progress.current}</p>}</span>}
      {item.latestArtifactTitle && <p className="ln-board-artifact">{t('最近产物：{0}',item.latestArtifactTitle)}</p>}
      <button type="button" className="ln-board-action" disabled={!!unavailable || !!problem} onClick={() => openCard(item)}>{item.bucket === 'review' ? t('查看成果') : t('打开会话')}</button>
      {unavailable && <small>{unavailable}</small>}
    </article>
  }
  return <SurfaceDialog open={open} onClose={onClose} theme={theme} title={t('协作面板')} description={t('按任务查看 · 要你处理、工作中、待查看')}>
    <section className="ln-bot-board">
      <div className="ln-bot-board-header">
        <div className="ln-bot-board-toolbar"><button type="button" disabled={refreshing} aria-busy={refreshing} onClick={() => void reload()}>{refreshing ? t('正在更新…') : t('刷新看板')}</button><button type="button" onClick={onCreate}>{t('新建助手')}</button></div>
        <label className="ln-bot-board-search"><Icon name="search" size={14}/><input aria-label={t('搜索协作面板')} value={query} onChange={event => setQuery(event.target.value)} placeholder={t('搜索工作项、负责人')}/></label>
        <div className="ln-board-filter" role="radiogroup" aria-label={t('看板状态')}>
          <label className={filter === 'all' ? 'is-selected' : ''}><input type="radio" name="board-filter" value="all" checked={filter === 'all'} onChange={() => setFilter('all')}/>{filter === 'all' && <small aria-hidden="true">✓</small>}<span>{t('全部状态')}</span></label>
          {columns.map(column => <label key={column.bucket} className={filter === column.bucket ? 'is-selected' : ''}><input type="radio" name="board-filter" value={column.bucket} checked={filter === column.bucket} onChange={() => setFilter(column.bucket)}/>{filter === column.bucket && <small aria-hidden="true">✓</small>}<span>{t(column.label)}</span></label>)}
        </div>
      </div>
      <p className="ln-bot-board-summary">{t('要你处理 {0} · 工作中 {1} · 待查看 {2} · 上次更新 {3}',count('needsYou'),count('working'),count('review'),updated || t('尚无成功更新'))}</p>
      {storageError && <p role="alert">{storageError === 'read' ? t('无法读取本机查看标记；待查看状态可能不完整。') : t('查看标记未能保存；稍后可能再次显示待查看。')}</p>}
      {problem && <p role="alert">{t('状态未确认：{0} · 上次更新 {1}',problem,updated || t('尚无成功更新'))}</p>}
      <div className="ln-board-columns">{columns.map(column => {
        const columnCards = visible.filter(item => item.bucket === column.bucket)
        return <section key={column.bucket} className="ln-board-column"><h3><Icon name={column.icon} size={15}/><span>{t(column.label)}</span><small>{columnCards.length}</small></h3>{columnCards.map(card)}{!!visible.length && (filter === 'all' || column.bucket === filter) && !columnCards.length && <p className="ln-board-column-empty">{t('暂无工作项')}</p>}</section>
      })}</div>
      {!cards.length && !problem && !refreshing && <Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name="board" size={18}/></EmptyMedia><EmptyTitle>{t('还没有工作项')}</EmptyTitle><EmptyDescription>{t('看板只读展示要你处理、工作中、待查看的工作项；先创建一个工作项，或新建一位助手开始协作。')}</EmptyDescription></EmptyHeader><EmptyContent><button type="button" onClick={onCreate}>{t('新建助手')}</button></EmptyContent></Empty>}
      {!!cards.length && !problem && !visible.length && <Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name="search" size={18}/></EmptyMedia><EmptyTitle>{t('没有匹配的工作项')}</EmptyTitle><EmptyDescription>{t('换一个关键词，或清除搜索和状态筛选。')}</EmptyDescription></EmptyHeader><EmptyContent><button type="button" onClick={() => { setQuery(''); setFilter('all') }}>{t('清除筛选')}</button></EmptyContent></Empty>}
      <details className="ln-bot-board-other"><summary>{t('空闲 {0} · 离线 {1}',idleCount,otherRows.length - idleCount)}</summary>{otherRows.map(row => onDetails
        ? <button type="button" key={row.key} className="ln-board-other-row" onClick={() => onDetails(row)}><span>{row.name}</span><small>{t(row.status)} · {row.runtimeLabel ?? t('未配置')}</small></button>
        : <div key={row.key} className="ln-board-other-row"><span>{row.name}</span><small>{t(row.status)} · {row.runtimeLabel ?? t('未配置')}</small></div>)}</details>
    </section>
  </SurfaceDialog>
}
