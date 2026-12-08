import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ContextManifestView, ThreadSnapshot } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import type { AgentProfile } from './types'
import { conflictTools, highRiskToConfirm, hookReviewSnapshot, itemKey, pendingHookReview, sameSelection, selectionsOf,
  type CapabilityCatalog, type HookReviewSnapshot } from '../member-catalog-model'
import { createCapabilityPort } from './capability-service'
import { RunDeliveryLine, type RunDeliveryEvidence } from './CapabilityPanel'
import { readThreadDeliverySnapshot } from './service'
import { AssistantCapabilityPicker } from './AssistantCapabilityPicker'
import { FormMessage, SurfaceDialog } from './Controls'
import { Icon } from './icons'
import { HookScopeSummary } from './HookScopeSummary'
import { UiText, uiAttribute } from '../interface-language'

/** 只取投影里本次证据需要的两类条目；来源是 threads.snapshot（经 readThreadDeliverySnapshot）。 */
export type DeliveryReading = Pick<ThreadSnapshot, 'agentRuns' | 'contextManifests'>
const DELIVERY_KINDS = ['skill', 'mcp', 'rule', 'hook'] as const
const DELIVERY_LABEL: Record<(typeof DELIVERY_KINDS)[number], string> = { skill: 'Skills', mcp: 'MCP', rule: '规则', hook: 'Hooks' }

/**
 * 先选这位助手最新的一次 Run，再只认同一个 agentRunId 的清单。
 * 这个 Run 没有清单时只返回 runId + 空证据（界面说 unproven），绝不回退旧 Run 的清单。
 */
export function deliveryEvidenceFor(agentId: string, reading: DeliveryReading): { runId: string | null; evidence: RunDeliveryEvidence | null } {
  const runs = reading.agentRuns.filter(run => run.agentId === agentId)
  if (!runs.length) return { runId: null, evidence: null }
  const latest = runs.reduce((best, run) => (run.createdAt > best.createdAt || (run.createdAt === best.createdAt && run.id > best.id) ? run : best))
  const manifest = reading.contextManifests.find(entry => entry.agentRunId === latest.id)
  if (!manifest) return { runId: latest.id, evidence: null }
  return { runId: latest.id, evidence: runDeliveryEvidence(agentId, latest.id, latest.status, manifest) }
}

/** 清单字段原样映射到既有 AgentRunDiagnosticView.contextManifest 形状；不吃摘要以外的东西。 */
function runDeliveryEvidence(agentId: string, agentRunId: string, status: RunDeliveryEvidence['status'], manifest: ContextManifestView): RunDeliveryEvidence {
  return {
    agentId,
    agentRunId,
    status,
    manifest: {
      manifestId: manifest.id,
      renderedPayloadDigest: manifest.renderedPayloadDigest,
      charterDeliveryMode: manifest.bootstrap?.deliveryMode ?? null,
      threadMessageBoundarySequence: manifest.threadMessageBoundarySequence,
      skillExposureDigest: manifest.skillExposureDigest,
      mcpExposureDigest: manifest.mcpExposureDigest,
      mcpProjectionDigest: manifest.mcpProjectionDigest,
      attachmentDigest: manifest.attachmentDigest
    },
    delivery: manifest.delivery?.status ?? null,
    skills: manifest.skillExposure?.skills ?? [],
    mcp: manifest.mcpExposure?.servers ?? []
  }
}

/** Existing assistants use the same discovery/import surface as creation. */
export function AssistantCapabilityEditor({ environment, agent, theme, threadId, onDirtyChange, onBusyChange, onSaved }: {
  environment: BusinessEnvironment; agent: AgentProfile; theme: 'day' | 'night'; threadId?: string
  onDirtyChange?(dirty:boolean):void; onBusyChange?(busy:boolean):void; onSaved?():void
}) {
  const port=useMemo(()=>createCapabilityPort(environment.client,threadId),[environment.client,threadId])
  const [catalog,setCatalog]=useState<CapabilityCatalog|null>(null)
  const catalogRef=useRef<CapabilityCatalog|null>(null)
  const catalogScope=useRef(threadId)
  const [keys,setKeys]=useState<string[]>([])
  const [saving,setSaving]=useState(false)
  const [importing,setImporting]=useState(false)
  const [error,setError]=useState('')
  const [saved,setSaved]=useState(false)
  const [conflict,setConflict]=useState(false)
  const [epoch,setEpoch]=useState(0)
  const reviewGeneration=useRef(0)
  const saveGeneration=useRef(0)
  useEffect(()=>{saveGeneration.current++;setSaving(false);return()=>{saveGeneration.current++}},[port])
  const [review,setReview]=useState<HookReviewSnapshot|null>(null)
  const [preview,setPreview]=useState<'idle'|'reading'|'ready'|'unsupported'|'error'>('idle')
  // 本次运行交付证据：只从这份 thread 的 threads.snapshot 读取，身份/世代一变就作废。
  const [delivery,setDelivery]=useState<{identity:string;runId:string|null;evidence:RunDeliveryEvidence|null;failed:boolean}|null>(null)
  const [deliveryEpoch,setDeliveryEpoch]=useState(0)
  const deliveryGeneration=useRef(0)
  const deliveryIdentity=`${agent.agentId}\u0000${threadId??''}`
  const selected=new Set(keys)
  const items=useMemo(()=>catalog?.items.map(item=>({...item,selected:item.kind==='skill'&&item.source==='工具箱'?item.selected:selected.has(itemKey(item))}))??[],[catalog,keys])
  const dirty=!!catalog&&!sameSelection(catalog.items,items)
  const callbacks=useRef({onDirtyChange,onBusyChange,onSaved});callbacks.current={onDirtyChange,onBusyChange,onSaved}
  useEffect(()=>{callbacks.current.onDirtyChange?.(dirty);return()=>callbacks.current.onDirtyChange?.(false)},[dirty])
  useEffect(()=>{callbacks.current.onBusyChange?.(saving||importing);return()=>callbacks.current.onBusyChange?.(false)},[saving,importing])
  useEffect(()=>{
    const ticket=++deliveryGeneration.current
    const identity=deliveryIdentity
    if(!threadId){setDelivery(null);return()=>{deliveryGeneration.current++}}
    void readThreadDeliverySnapshot(environment.client,threadId).then(snapshot=>{
      if(ticket!==deliveryGeneration.current)return
      const picked=deliveryEvidenceFor(agent.agentId,snapshot)
      setDelivery({identity,...picked,failed:false})
    }).catch(()=>{if(ticket===deliveryGeneration.current)setDelivery({identity,runId:null,evidence:null,failed:true})})
    return()=>{deliveryGeneration.current++}
  },[agent.agentId,deliveryEpoch,deliveryIdentity,environment.client,threadId])
  const currentDelivery=delivery&&delivery.identity===deliveryIdentity&&(delivery.evidence===null||delivery.evidence.agentId===undefined||delivery.evidence.agentId===agent.agentId)?delivery:null
  const readCatalog=useCallback((next:CapabilityCatalog)=>{
    const before=catalogRef.current
    if(before&&catalogScope.current!==threadId){
      reviewGeneration.current++;setReview(null);setConflict(true);setError('工作位置已改变。你的选择仍保留，请重新读取后确认。');return
    }
    if(before&&!sameSelection(before.items,next.items)){
      setConflict(true);setError('这个助手的能力被其他操作更新了。你的选择仍保留，请核对后重新读取。');return
    }
    catalogScope.current=threadId;catalogRef.current=next;setCatalog(next);reviewGeneration.current++;setReview(null)
    if(!before)setKeys(next.items.filter(item=>item.selected&&!(item.kind==='skill'&&item.source==='工具箱')).map(itemKey))
  },[threadId])
  const select=(next:string[])=>{setKeys(next);setSaved(false);setError('');setPreview('idle')}
  const reload=()=>{catalogRef.current=null;setCatalog(null);setKeys([]);setConflict(false);setError('');setReview(null);setEpoch(value=>value+1)}
  const submit=async(snapshot?:HookReviewSnapshot)=>{
    if(!catalog||saving||importing||conflict)return
    if(catalogScope.current!==threadId){setReview(null);setConflict(true);setError('工作位置已改变，请重新读取后确认。');return}
    if(snapshot&&(snapshot.agentId!==agent.agentId||snapshot.revision!==catalog.revision||snapshot.token!==reviewGeneration.current)){
      setReview(null);setError('能力内容或运行范围已改变，请重新确认。');return
    }
    const ticket=++saveGeneration.current
    setSaving(true);setError('')
    try{
      const next=await port.save(catalog,items,snapshot)
      if(ticket!==saveGeneration.current)return
      catalogRef.current=next;setCatalog(next);setKeys(next.items.filter(item=>item.selected&&!(item.kind==='skill'&&item.source==='工具箱')).map(itemKey));setReview(null);setSaved(true);reviewGeneration.current++;setEpoch(value=>value+1);callbacks.current.onSaved?.()
    }catch(cause){if(ticket===saveGeneration.current)setError(cause instanceof Error?cause.message:'保存失败，选择已保留。')}finally{if(ticket===saveGeneration.current)setSaving(false)}
  }
  const save=()=>{
    if(!catalog||saving||conflict)return
    if(conflictTools(items).length){setError('选中的能力有同名工具冲突，请关闭一个冲突项。');return}
    const risky=highRiskToConfirm(items,catalog.items),pending=pendingHookReview(items)
    if(!risky.length&&!pending.length){void submit();return}
    const snapshot=hookReviewSnapshot({agentId:agent.agentId,revision:catalog.revision,token:reviewGeneration.current,acknowledgeHighRisk:risky.length>0,selections:selectionsOf(items),pending})
    if(!snapshot){setError('完整的 Hook 正文或范围无法确认，未授予权限。');return}
    setReview(snapshot)
  }
  const inspect=async()=>{
    if(!catalog||dirty)return
    setPreview('reading')
    const result=await port.preview(agent.agentId,catalog.runtime)
    setPreview(result.status)
  }
  return <section className="ln-capability-editor" aria-label={`${agent.displayName}的能力`}>
    <AssistantCapabilityPicker key={`${agent.agentId}:${epoch}`} environment={environment} threadId={threadId} catalogAgentId={agent.agentId} runtime={agent.runtimeConfiguration?.adapterKind??null} selectedKeys={keys} onSelection={select} theme={theme} disabled={saving||conflict} onBusyChange={setImporting} onCatalogue={readCatalog}/>
    {error&&<FormMessage error>{error}</FormMessage>}{conflict&&<button type="button" className="ln-action" onClick={reload}>{<UiText zh={"放弃本地修改并重新读取"} />}</button>}
    {saved&&!dirty&&<FormMessage>{<UiText zh={"能力选择已保存，下一次运行采用新配置。是否真正加载以执行记录为准。"} />}</FormMessage>}
    {preview==='ready'&&<FormMessage>{<UiText zh={"下一次配置已生成。该检查不代表模型或工具已经实际执行。"} />}</FormMessage>}
    {preview==='unsupported'&&<FormMessage>{<UiText zh={"当前 AI 引擎不提供统一配置预览；没有将它标为已生效。"} />}</FormMessage>}
    {preview==='error'&&<FormMessage error>{<UiText zh={"预览未完成，已保存的选择没有改变。"} />}</FormMessage>}
    {threadId&&<section className="ln-cap-delivery" aria-label="本次运行交付证据">
      <div className="ln-panel-title"><small>{currentDelivery?.runId?`本次运行证据 · 运行 ${currentDelivery.runId.slice(0,8)}`:'本次运行证据 · 还没有读到这个助手的运行'}</small><button type="button" className="ln-action" disabled={saving||importing} onClick={()=>setDeliveryEpoch(value=>value+1)}>{<UiText zh={"刷新"} />}</button></div>
      {currentDelivery?.failed&&<FormMessage error>这次运行的交付证据暂时读不到，不会拿旧运行或预览代替。</FormMessage>}
      {currentDelivery?.runId&&!currentDelivery.evidence&&!currentDelivery.failed&&<p className="ln-native-help">这个运行还没有可读的输入清单回执，因此只能说不知道，不回退到更早的运行。</p>}
      {DELIVERY_KINDS.map(kind=><div key={kind} data-delivery-kind={kind}><small>{DELIVERY_LABEL[kind]}</small><RunDeliveryLine kind={kind} evidence={currentDelivery?.evidence??null}/></div>)}
      <p className="ln-native-help">证据来自这次运行的输入清单：技能/MCP 按逐项状态，规则只到引导通道，Hook 没有交付通道。已保存和下次配置都不算加载。</p>
    </section>}
    <footer className="ln-cap-editor-footer"><span><Icon name={dirty?'clock':'check'} size={13}/>{dirty?'修改尚未保存':uiAttribute("{0} 项已选", keys.length)}</span><button type="button" className="ln-action" disabled={!catalog||dirty||saving||importing||preview==='reading'} onClick={()=>{void inspect()}}>{<UiText zh={"检查下次配置"} />}</button><button type="button" className="ln-action is-primary" disabled={!dirty||saving||importing||conflict} onClick={save}>{saving?'保存中…':'保存能力'}</button></footer>
    <SurfaceDialog open={review!==null} title={uiAttribute("确认能力权限")} description={uiAttribute("仅授权列出的助手、内容和工作范围。")} theme={theme} onClose={()=>{if(!saving)setReview(null)}} className="ln-room-dialog"><div className="ln-room-content">{review&&<>{highRiskToConfirm(items,catalog?.items??[]).map(item=><div className="ln-review-card" key={itemKey(item)}><h3>{item.name}</h3><p>{item.note||'可能执行命令或访问外部资源。'}</p></div>)}{review.entries.map(entry=><div className="ln-review-card" key={entry.id}><h3>{entry.name}</h3><HookScopeSummary scope={entry.scope}/><pre>{entry.body}</pre></div>)}<footer className="ln-form-actions"><button type="button" className="ln-action" disabled={saving} onClick={()=>setReview(null)}>{<UiText zh={"取消"} />}</button><button type="button" className="ln-action is-primary" disabled={saving} onClick={()=>{void submit(review)}}>{<UiText zh={"确认并保存"} />}</button></footer></>}</div></SurfaceDialog>
  </section>
}
