import { useId, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import type { AgentProfile, HearthReviewItem, MemoryRecord } from '@contracts'
import { AppDialogContent, AppDialogHeader, DialogControlIcon } from './AppDialog'
import { MemberAvatar } from './MemberAvatar'
import { agentName, formatTime, kindLabel, reviewResolutionLabel, reviewStatusLabel, shortId } from './memory-presentation'
import { UiText, uiAttribute } from './interface-language'

export type ReviewResolution = (
  item: HearthReviewItem,
  action: 'reject'
) => Promise<boolean>

export function MemoryReviewDialog({
  open, reviewItems, memories, agents, busy, error, needsRefresh,
  onOpenChange, onResolve, onRefresh, onRestoreFocus
}: {
  open: boolean
  reviewItems: HearthReviewItem[]
  memories: MemoryRecord[]
  agents: AgentProfile[]
  busy: string | null
  error: string | null
  needsRefresh: boolean
  onOpenChange(open: boolean): void
  onResolve: ReviewResolution
  onRefresh(): Promise<void>
  onRestoreFocus(): void
}): React.JSX.Element {
  const descriptionId = useId()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const pending = reviewItems.filter((item) => item.status === 'pending')
  const history = reviewItems.filter((item) => item.status !== 'pending')
  const selected = pending.find((item) => item.reviewItemId === selectedId) ?? pending[0] ?? null
  const index = selected ? pending.indexOf(selected) : -1
  const disabled = busy !== null || needsRefresh

  const target = memories.find((memory) => memory.id === selected?.targetMemoryId)
  const reject = async (): Promise<void> => {
    if (!selected || disabled) return
    const nextId = pending[index + 1]?.reviewItemId ?? pending[index - 1]?.reviewItemId ?? null
    if (await onResolve(selected, 'reject')) setSelectedId(nextId)
  }
  const avatar = (item: HearthReviewItem): React.JSX.Element => {
    const agent = agents.find((candidate) => candidate.agentId === item.sourceAgentId)
    return <MemberAvatar agentId={item.sourceAgentId} avatarRef={agent?.avatarRef ?? null} displayName={agentName(item.sourceAgentId, agents)} builtinPiPrimary={agent?.isBuiltinPiPrimary === true} size="mention" decorative />
  }
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Overlay className="dialog-overlay app-dialog-overlay memory-dialog-overlay memory-review-overlay" />
      <AppDialogContent className="memory-review-dialog" tone="neutral" aria-describedby={descriptionId}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          const content = event.target instanceof HTMLElement ? event.target : null
          content?.querySelector<HTMLButtonElement>('.app-dialog-close')?.focus({ preventScroll: true })
        }}
        onCloseAutoFocus={(event) => { event.preventDefault(); onRestoreFocus() }}>
        <AppDialogHeader title={uiAttribute('旧共享记忆候选')} closeLabel={uiAttribute('关闭旧共享记忆候选')}
          descriptionId={descriptionId}
          description={pending.length > 0
            ? uiAttribute('{0} 条旧候选；已停止接受，不会成为任何助手的记忆。', String(pending.length))
            : needsRefresh ? uiAttribute('请刷新以确认最新记录') : uiAttribute('全部处理完成')} />
        {error && <div className="memory-review-error" role="alert">
          <span>{error}</span>
          {needsRefresh && <button className="quiet-button" type="button" disabled={busy !== null} onClick={() => void onRefresh()}><UiText zh="刷新列表" /></button>}
        </div>}
        {selected && <nav className="memory-review-mobile-nav" aria-label={uiAttribute('切换审核项')}>
          <button className="quiet-button" type="button" disabled={disabled || index <= 0} onClick={() => setSelectedId(pending[index - 1].reviewItemId)}><UiText zh="上一条" /></button>
          <span>{index + 1} / {pending.length}</span>
          <button className="quiet-button" type="button" disabled={disabled || index >= pending.length - 1} onClick={() => setSelectedId(pending[index + 1].reviewItemId)}><UiText zh="下一条" /></button>
        </nav>}
        <div className="memory-review-workbench">
          <div className="memory-review-catalog">
            <div className="memory-review-queue-title"><UiText zh={pending.length ? '待审核' : '审核记录'} />{pending.length > 0 && <span>{pending.length}</span>}</div>
            {pending.map((item) => <button key={item.reviewItemId} type="button"
              className={`memory-review-selection${item === selected ? ' selected' : ''}`}
              aria-pressed={item === selected} disabled={disabled} onClick={() => setSelectedId(item.reviewItemId)}>
              {avatar(item)}
              <span className="memory-catalog-copy"><strong>{item.candidateBody}</strong><span className="memory-catalog-context">
                <span>{agentName(item.sourceAgentId, agents)} · {item.requestedAction === 'add' ? uiAttribute('新增') : uiAttribute('修订')}</span>
                {item.stale && <span className="memory-review-due"><UiText zh="基准已变化" /></span>}
              </span></span>
            </button>)}
            <ReviewHistory items={history} agents={agents} expanded={pending.length === 0} />
          </div>
          <div className="memory-review-detail" aria-busy={busy !== null}>
            {selected ? <>
              <header className="memory-detail-context">
                {avatar(selected)}
                <div className="memory-detail-owner"><strong>{agentName(selected.sourceAgentId, agents)}</strong>
                  <span>{selected.requestedAction === 'add' ? uiAttribute('旧共享记忆新增建议') : uiAttribute('旧共享记忆修订建议')} · {kindLabel(selected.candidateKind)}</span>
                </div>
              </header>
              <div className="memory-review-scroll" key={selected.reviewItemId}>
                <p className="memory-review-warning" role="status"><UiText zh="共享记忆已停止接受。旧候选仅供查看或拒绝，不会自动交给 Pi 或其他助手。" /></p>
                {selected.requestedAction === 'revise' && <section className="memory-review-existing">
                  <h3><UiText zh="当前记忆" /></h3>
                  <p>{target?.currentBody ?? uiAttribute('目标记忆正文不可用')}</p>
                </section>}
                <section className="memory-reading-sheet">
                  {selected.requestedAction === 'revise' && <h3><UiText zh="建议内容" /></h3>}
                  <div className="memory-detail-body">{selected.candidateBody}</div>
                  <div className="memory-retrieval-keys" aria-label={uiAttribute('检索词')}>{selected.candidateRetrievalKeys?.map((key) => <span key={key}>{key}</span>)}</div>
                </section>
                <details className="memory-detail-disclosure">
                  <summary><UiText zh="提交详情" /><DialogControlIcon name="chevron" /></summary>
                  <dl className="memory-detail-facts">
                    <div><dt><UiText zh="提交时间" /></dt><dd>{formatTime(selected.createdAt)}</dd></div>
                    <div><dt><UiText zh="来源会话" /></dt><dd>{shortId(selected.sourceThreadId)}</dd></div>
                    {selected.requestedAction === 'revise' && <>
                      <div><dt><UiText zh="目标记忆" /></dt><dd>{shortId(selected.targetMemoryId)}</dd></div>
                      <div><dt><UiText zh="基准版本" /></dt><dd>{shortId(selected.baseRevisionId)}</dd></div>
                    </>}
                  </dl>
                </details>
              </div>
            </> : <div className="memory-review-complete">
              <span className="memory-shared-avatar" aria-hidden="true"><DialogControlIcon name="check" /></span>
              <h3><UiText zh={needsRefresh ? '等待刷新' : '已处理完'} /></h3>
              <p><UiText zh={needsRefresh ? '刷新后可查看最新审核记录。' : '可以回到记忆页继续查看。'} /></p>
              <div className="memory-review-mobile-history"><ReviewHistory items={history} agents={agents} expanded /></div>
            </div>}
            <footer className="memory-review-footer">
              <Dialog.Close asChild><button type="button" className={selected ? 'quiet-button memory-review-return' : 'primary-button memory-review-return'}><UiText zh="返回记忆" /></button></Dialog.Close>
              {selected && <div className="memory-review-actions">
                <button className="quiet-button" type="button" disabled={disabled} onClick={() => void reject()}><UiText zh="拒绝" /></button>
              </div>}
            </footer>
          </div>
        </div>
      </AppDialogContent>
    </Dialog.Portal>
  </Dialog.Root>
}

function ReviewHistory({ items, agents, expanded }: { items: HearthReviewItem[]; agents: AgentProfile[]; expanded: boolean }): React.JSX.Element {
  return <details className="memory-review-history" key={String(expanded)} open={expanded || undefined}>
    <summary><UiText zh="处理记录" /><span>{items.length}</span><DialogControlIcon name="chevron" /></summary>
    {items.length === 0 && <p><UiText zh="还没有已处理的审核记录。" /></p>}
    {items.map((item) => <details key={item.reviewItemId} className="memory-review-history-item">
      <summary><span>{agentName(item.sourceAgentId, agents)}</span><span>{reviewStatusLabel(item.status)}</span></summary>
      <p>{reviewResolutionLabel(item)}</p>
      <time>{formatTime(item.resolvedAt ?? item.createdAt)}</time>
      {item.status === 'accepted' && <p>{item.editedBeforeAcceptance ? uiAttribute("正式记忆 {0} · 版本 {1} · 接受前已编辑", shortId(item.acceptedMemoryId), shortId(item.acceptedRevisionId)) : uiAttribute("正式记忆 {0} · 版本 {1}", shortId(item.acceptedMemoryId), shortId(item.acceptedRevisionId))}</p>}
    </details>)}
  </details>
}
