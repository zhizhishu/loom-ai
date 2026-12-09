import { useEffect, useMemo, useState } from 'react'
import type { LoomDependency } from '@contracts'
import type { ThreadClient } from '../camp-client'
import type { AgentProfile, ArtifactSelection, WorkBundle } from './types'
import { FormMessage } from './Controls'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { Icon } from './icons'
import { FactGraph } from './FactGraph'
import { dependencyReadKey, type DependencyRead } from './graph-layout'
import { uiAttribute } from '../interface-language'

/** Read-only fact projection. Edges come from dependency/lineage IDs, never time. */
export function WorkMap({ bundles, agents, client, onArtifact, onConversation, initialView = 'flow', hideViewTabs = false, focusedTaskId, onTaskSelect, onCreateWork }: {
  bundles: WorkBundle[]; agents: AgentProfile[]; client: ThreadClient
  onArtifact(value: ArtifactSelection): void; onConversation(threadId: string): void
  initialView?: 'flow' | 'assets'; hideViewTabs?: boolean; focusedTaskId?: string | null; onTaskSelect?(taskId: string | null): void
  onCreateWork?(): void
}) {
  const [view, setView] = useState<'flow' | 'assets'>(initialView)
  useEffect(() => setView(initialView), [initialView])
  const [reload, setReload] = useState(0)
  const signature = dependencyReadKey(bundles)
  // A new client, bundle signature or retry invalidates old facts *during render*, before effects run.
  const request = useMemo(() => ({ client, missionIds: bundles.map(bundle => bundle.mission.missionId) }), [client, signature, reload])
  const [snapshot, setSnapshot] = useState<{ request: typeof request; reads: Record<string, DependencyRead> } | null>(null)
  useEffect(() => {
    let cancelled = false
    void Promise.all(request.missionIds.map(async (missionId): Promise<[string, DependencyRead]> => {
      try {
        const value = await request.client.request<LoomDependency[]>('loom.dependencies.list', { missionId })
        if (!Array.isArray(value) || !value.every(edge =>
          typeof edge?.dependencyId === 'string' && typeof edge.upstreamTaskId === 'string' &&
          typeof edge.downstreamTaskId === 'string' && (edge.resolution === null || typeof edge.resolution?.resolvedAt === 'string')
        )) throw new Error(uiAttribute('工作依赖返回了不兼容的数据。'))
        return [missionId, { status: 'loaded', dependencies: value }]
      } catch (cause) {
        const message = cause instanceof Error && cause.message.trim() ? cause.message : uiAttribute('工作依赖暂时读取失败。')
        return [missionId, { status: 'failed', message }]
      }
    })).then(entries => { if (!cancelled) setSnapshot({ request, reads: Object.fromEntries(entries) }) })
    return () => { cancelled = true }
  }, [request])
  const reads = snapshot?.request === request ? snapshot.reads : undefined
  const failure = reads && Object.values(reads).find(read => read.status === 'failed')
  const taskCount = bundles.reduce((sum, bundle) => sum + bundle.tasks.length, 0)
  const assetCount = bundles.reduce((sum, bundle) => sum + bundle.artifacts.length, 0)
  return <section className="ln-work-map" aria-label={uiAttribute('工作与资产关系图')}>
    {!hideViewTabs && <nav className="ln-segment-tabs ln-map-tabs" aria-label={uiAttribute('关系图类型')}><button type="button" className={view === 'flow' ? 'is-selected' : ''} onClick={() => setView('flow')}>{uiAttribute('工作流程')}</button><button type="button" className={view === 'assets' ? 'is-selected' : ''} onClick={() => setView('assets')}>{uiAttribute('资产关系')}</button></nav>}
    <div className="ln-map-legend"><span>{uiAttribute('{0} 项工作', taskCount)}</span><span>{uiAttribute('{0} 份文件', assetCount)}</span><span>{uiAttribute('来自真实记录 · 只读')}</span></div>
    {failure?.status === 'failed' && <><FormMessage error>{failure.message}</FormMessage><button type="button" className="ln-action" onClick={() => setReload(value => value + 1)}>{uiAttribute('重新读取依赖')}</button></>}
    {!bundles.length && <Empty className="ln-empty--dock"><EmptyHeader><EmptyMedia variant="icon"><Icon name="branch" size={18}/></EmptyMedia><EmptyTitle>{uiAttribute('建立第一项工作后，流程和成果关系会出现在这里')}</EmptyTitle><EmptyDescription>{uiAttribute('任务、依赖和成果全部来自真实记录，这里不推测关系，也不按时间连线。')}</EmptyDescription></EmptyHeader>{onCreateWork && <EmptyContent><button type="button" className="ln-action" onClick={onCreateWork}>{uiAttribute('创建一项工作')}</button></EmptyContent>}</Empty>}
    {bundles.map(bundle => <section key={bundle.mission.missionId} className="ln-map-lane"><h3>{bundle.mission.title}</h3>
      <FactGraph key={`${bundle.mission.missionId}:${view}`} bundle={bundle} agents={agents} dependencyRead={reads?.[bundle.mission.missionId]} view={view} focusedTaskId={focusedTaskId} onTaskSelect={onTaskSelect} onArtifact={onArtifact} onConversation={onConversation}/>
    </section>)}
  </section>
}
