import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ContextManifestView, ThreadSnapshot } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import type { AgentProfile } from './types'
import { conflictTools, highRiskToConfirm, hookReviewSnapshot, itemKey, pendingHookReview, sameSelection, selectionsOf, selectRefusal,
  type CapabilityCatalog, type CapabilityItem, type HookReviewSnapshot } from '../member-catalog-model'
import { createCapabilityPort } from './capability-service'
import { CapabilityRow, RunDetails, hookRunSupport, type RunDeliveryEvidence } from './CapabilityPanel'
import { readThreadDeliverySnapshot } from './service'
import { AssistantCapabilityPicker } from './AssistantCapabilityPicker'
import { McpBadges, useManagedMcp } from './CapabilityLibrary'
import { hookRiskWarning } from './native-source-presentation'
import { FormMessage, SurfaceDialog } from './Controls'
import { Icon } from './icons'
import { HookScopeSummary } from './HookScopeSummary'
import { UiText, uiAttribute } from '../interface-language'

/** 只取投影里这次运行需要的两类条目；来源是 threads.snapshot（经 readThreadDeliverySnapshot）。 */
export type DeliveryReading = Pick<ThreadSnapshot, 'agentRuns' | 'contextManifests'>

/**
 * 先选这位助手最新的一次 Run，再只认同一个 agentRunId 的清单。
 * 这个 Run 没有清单时只返回 runId + 空记录，绝不回退旧 Run 的清单。
 */
export function deliveryEvidenceFor(agentId: string, reading: DeliveryReading): { runId: string | null; evidence: RunDeliveryEvidence | null } {
  const runs = reading.agentRuns.filter(run => run.agentId === agentId)
  if (!runs.length) return { runId: null, evidence: null }
  const latest = runs.reduce((best, run) => (run.createdAt > best.createdAt || (run.createdAt === best.createdAt && run.id > best.id) ? run : best))
  const manifest = reading.contextManifests.find(entry => entry.agentRunId === latest.id)
  if (!manifest) return { runId: latest.id, evidence: null }
  return { runId: latest.id, evidence: runDeliveryEvidence(agentId, latest.id, latest.status, manifest) }
}

/** 清单字段原样映射到既有诊断形状；只读本文件需要的事实。 */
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
  const [loading,setLoading]=useState(true)
  const catalogRef=useRef<CapabilityCatalog|null>(null)
  const catalogScope=useRef(threadId)
  const [keys,setKeys]=useState<string[]>([])
  const [saving,setSaving]=useState(false)
  const [importing,setImporting]=useState(false)
  const [error,setError]=useState('')
  const [saved,setSaved]=useState(false)
  const [conflict,setConflict]=useState(false)
  const [epoch,setEpoch]=useState(0)
  const [addKind,setAddKind]=useState<'skill'|'mcp'|'rule'|'hook'|null>(null)
  const reviewGeneration=useRef(0)
  const saveGeneration=useRef(0)
  const loadGeneration=useRef(0)
  const previewGeneration=useRef(0)
  useEffect(()=>{saveGeneration.current++;setSaving(false);return()=>{saveGeneration.current++}},[port])
  const [review,setReview]=useState<HookReviewSnapshot|null>(null)
  const [preview,setPreview]=useState<'idle'|'reading'|'ready'|'unsupported'|'error'>('idle')
  // 这次运行加载了什么：只从这份 thread 的 threads.snapshot 读取，身份/世代一变就作废。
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
    previewGeneration.current++;setPreview('idle')
    if(before&&catalogScope.current!==threadId){
      reviewGeneration.current++;setReview(null);setConflict(true);setError(uiAttribute('工作目录变了。你的选择已保留，请刷新后核对。'));return
    }
    // Adding an unchecked library entry changes the revision, not anyone's choices.
    const existing = new Set(before?.items.map(itemKey))
    if(before&&(!sameSelection(before.items,next.items.filter(item=>existing.has(itemKey(item))))||
      next.items.some(item=>!existing.has(itemKey(item))&&item.selected))){
      setConflict(true);setError(uiAttribute('这位助手的能力刚有变动。你的选择已保留，请核对后刷新。'));return
    }
    catalogScope.current=threadId;catalogRef.current=next;setCatalog(next);reviewGeneration.current++;setReview(null)
    if(!before)setKeys(next.items.filter(item=>item.selected&&!(item.kind==='skill'&&item.source==='工具箱')).map(itemKey))
  },[threadId])
  const load=useCallback(async()=>{
    const ticket=++loadGeneration.current
    setLoading(true);setError('')
    try{const next=await port.read(agent.agentId);if(ticket===loadGeneration.current)readCatalog(next)}
    catch(cause){if(ticket===loadGeneration.current){setError(cause instanceof Error?cause.message:uiAttribute('暂时读不到能力库，请重试。'));setCatalog(null)}}
    finally{if(ticket===loadGeneration.current)setLoading(false)}
  },[agent.agentId,port,readCatalog])
  useEffect(()=>{void load();return()=>{loadGeneration.current++;previewGeneration.current++}},[load])
  const select=(next:string[])=>{previewGeneration.current++;setKeys(next);setSaved(false);setError('');setPreview('idle')}
  const toggleItem=(item:CapabilityItem)=>{
    if(saving||conflict)return
    const key=itemKey(item)
    select(keys.includes(key)?keys.filter(value=>value!==key):[...keys,key])
  }
  const reload=()=>{catalogRef.current=null;setCatalog(null);setKeys([]);setConflict(false);setError('');setReview(null);setEpoch(value=>value+1);void load()}
  const submit=async(snapshot?:HookReviewSnapshot)=>{
    if(!catalog||saving||importing||conflict)return
    if(catalogScope.current!==threadId){setReview(null);setConflict(true);setError(uiAttribute('工作目录变了，请刷新后核对。'));return}
    if(snapshot&&(snapshot.agentId!==agent.agentId||snapshot.revision!==catalog.revision||snapshot.token!==reviewGeneration.current)){
      setReview(null);setError(uiAttribute('能力内容或执行范围变了，请重新确认。'));return
    }
    const ticket=++saveGeneration.current
    setSaving(true);setError('')
    try{
      const next=await port.save(catalog,items,snapshot)
      if(ticket!==saveGeneration.current)return
      catalogRef.current=next;setCatalog(next);setKeys(next.items.filter(item=>item.selected&&!(item.kind==='skill'&&item.source==='工具箱')).map(itemKey));setReview(null);setSaved(true);reviewGeneration.current++;setEpoch(value=>value+1);callbacks.current.onSaved?.()
    }catch(cause){if(ticket===saveGeneration.current)setError(cause instanceof Error?cause.message:uiAttribute('保存失败，选择已保留。'))}finally{if(ticket===saveGeneration.current)setSaving(false)}
  }
  const save=()=>{
    if(!catalog||saving||conflict)return
    if(conflictTools(items).length){setError(uiAttribute('有两个工具同名，请取消勾选其中一个。'));return}
    const risky=highRiskToConfirm(items,catalog.items),pending=pendingHookReview(items)
    if(!risky.length&&!pending.length){void submit();return}
    const snapshot=hookReviewSnapshot({agentId:agent.agentId,revision:catalog.revision,token:reviewGeneration.current,acknowledgeHighRisk:risky.length>0,selections:selectionsOf(items),pending})
    if(!snapshot){setError(uiAttribute('读不到完整的 Hook 命令或执行范围，没有授权。'));return}
    setReview(snapshot)
  }
  const inspect=async()=>{
    if(!catalog||dirty||conflict||saving||importing)return
    const ticket=++previewGeneration.current
    setPreview('reading')
    const result=await port.preview(agent.agentId,catalog.runtime)
    if(ticket===previewGeneration.current)setPreview(result.status)
  }
  const skills=items.filter(item=>item.kind==='skill'&&item.source!=='工具箱')
  const tools=items.filter(item=>item.kind==='mcp')
  const mcp = useManagedMcp(environment.client, addKind === null && tools.length > 0, catalog)
  const rules = items.filter(item => item.kind === 'rule')
  const hooks=items.filter(item=>item.kind==='hook')
  // Remote Pi does not run local Hooks; Claude Code and Codex do not support them.
  const hookSupport=hookRunSupport(agent.runtimeConfiguration?.adapterKind??null,agent.executionAvailability?.location)
  const addTitle=addKind==='mcp'?<UiText zh={"添加工具（MCP）"} />:addKind==='hook'?<UiText zh={"添加 Hooks"} />:addKind==='rule'?<UiText zh="添加规则"/>:<UiText zh={"添加技能"} />
  return <section className="ln-capability-editor" aria-label={uiAttribute('{0} 的能力', agent.displayName)}>
    {loading?<p className="ln-inspector-empty" role="status">{<UiText zh={"正在读取能力…"} />}</p>
      :!catalog?<><FormMessage error>{error||uiAttribute('暂时读不到能力库，请重试。')}</FormMessage><button type="button" className="ln-action" onClick={()=>{void load()}}>{<UiText zh={"重新读取"} />}</button></>
      :<>
        {addKind!==null
          ? <>
              <div className="ln-onboarding-section-head"><h3>{addTitle}</h3><button type="button" className="ln-action" disabled={saving||importing} onClick={()=>setAddKind(null)}><Icon name="left" size={14}/>{<UiText zh={"返回"} />}</button></div>
              <AssistantCapabilityPicker key={`${agent.agentId}:${addKind}:${epoch}`} embedded initialKind={addKind} environment={environment} threadId={threadId} catalogAgentId={agent.agentId} runtime={agent.runtimeConfiguration?.adapterKind??null} remote={agent.executionAvailability?.location==='remote'} selectedKeys={keys} onSelection={select} theme={theme} disabled={saving||conflict} onBusyChange={setImporting} onCatalogue={readCatalog}/>
            </>
          : <>
              <section className="ln-cap-block" aria-label={uiAttribute('技能')}>
                <div className="ln-panel-title"><h3>{<UiText zh={"技能"} />}</h3><button type="button" className="ln-action" disabled={saving||conflict} onClick={()=>setAddKind('skill')}><Icon name="plus" size={14}/>{<UiText zh={"添加"} />}</button></div>
                <div className="ln-cap-list">{skills.map(item=><CapabilityRow key={itemKey(item)} item={item} icon="bulb" saving={saving||conflict} refusal={selectRefusal(item)} onToggle={()=>toggleItem(item)}/>)}</div>
                {!skills.length&&<p className="ln-picker-empty">{<UiText zh={"还没有技能"} />}</p>}
              </section>
              <section className="ln-cap-block" aria-label={uiAttribute('工具（MCP）')}>
                <div className="ln-panel-title"><h3>{<UiText zh={"工具（MCP）"} />}</h3><button type="button" className="ln-action" disabled={saving||conflict} onClick={()=>setAddKind('mcp')}><Icon name="plus" size={14}/>{<UiText zh={"添加"} />}</button></div>
                <p className="ln-native-help">{uiAttribute('先在「插件与扩展」里启用连接，再选给这位助手。')}</p>
                {mcp.error && <FormMessage error>{mcp.error}</FormMessage>}
                <div className="ln-cap-list">{tools.map(item => <div key={itemKey(item)} data-mcp-id={item.id}>
                  <CapabilityRow item={item} icon="globe" saving={saving||conflict} refusal={selectRefusal(item)} onToggle={()=>toggleItem(item)}/>
                  <McpBadges connection={mcp.rows?.get(item.id)}/>
                </div>)}</div>
                {!tools.length&&<p className="ln-picker-empty">{uiAttribute('还没有 MCP 连接')}</p>}
              </section>
              <section className="ln-cap-block" aria-label={uiAttribute('规则（Rules）')}>
                <div className="ln-panel-title"><h3><UiText zh="规则（Rules）"/></h3><button type="button" className="ln-action" disabled={saving||conflict} onClick={()=>setAddKind('rule')}><Icon name="plus" size={14}/><UiText zh="添加"/></button></div>
                <div className="ln-cap-list">{rules.map(item=><CapabilityRow key={itemKey(item)} item={item} icon="file" saving={saving||conflict} refusal={selectRefusal(item)} onToggle={()=>toggleItem(item)}/>)}</div>
                {!rules.length&&<p className="ln-picker-empty"><UiText zh="还没有规则"/></p>}
              </section>
              <section className="ln-cap-block" aria-label={uiAttribute('Hooks')}>
                <div className="ln-panel-title"><h3>{<UiText zh={"Hooks"} />}</h3>{hookSupport==='local'&&<button type="button" className="ln-action" disabled={saving||conflict} onClick={()=>setAddKind('hook')}><Icon name="plus" size={14}/>{<UiText zh={"添加"} />}</button>}</div>
                {hookSupport==='local'
                  ? <><div className="ln-cap-list">{hooks.map(item=><CapabilityRow key={itemKey(item)} item={item} icon="branch" saving={saving||conflict} refusal={selectRefusal(item)} onToggle={()=>toggleItem(item)}/>)}</div>
                    {!hooks.length&&<p className="ln-picker-empty">{<UiText zh={"还没有 Hook"} />}</p>}</>
                  : <p className="ln-native-help">{hookSupport==='remote'?<UiText zh={"远程主机暂不支持"} />:<UiText zh={"暂不支持"} />}</p>}
              </section>
            </>}
        {error&&<FormMessage error>{error}</FormMessage>}{conflict&&<button type="button" className="ln-action" onClick={reload}>{<UiText zh={"放弃更改并刷新"} />}</button>}
        {saved&&!dirty&&<FormMessage>{<UiText zh={"已保存，下次运行生效"} />}</FormMessage>}
        {preview==='ready'&&<FormMessage>{<UiText zh={"检查通过，下次运行就会生效"} />}</FormMessage>}
        {preview==='unsupported'&&<FormMessage>{<UiText zh={"这个 AI 引擎不支持提前检查"} />}</FormMessage>}
        {preview==='error'&&<FormMessage error>{<UiText zh={"检查没完成，已保存的选择没变"} />}</FormMessage>}
        {addKind===null&&<RunDetails runId={currentDelivery?.runId??null} evidence={currentDelivery?.evidence??null} failed={!!currentDelivery?.failed} onRefresh={()=>setDeliveryEpoch(value=>value+1)}/>}
        <footer className="ln-cap-editor-footer"><span><Icon name={dirty?'clock':'check'} size={13}/>{dirty?<UiText zh={"修改尚未保存"} />:uiAttribute("{0} 项已选", keys.length)}</span><button type="button" className="ln-action" disabled={!catalog||dirty||conflict||saving||importing||preview==='reading'} onClick={()=>{void inspect()}}>{preview==='reading'?<UiText zh="正在检查…"/>:<UiText zh={"检查配置"} />}</button><button type="button" className="ln-action is-primary" disabled={!dirty||saving||importing||conflict} onClick={save}>{saving?<UiText zh={"保存中…"} />:<UiText zh={"保存能力"} />}</button></footer>
      </>}
    <SurfaceDialog open={review!==null} title={uiAttribute("确认能力权限")} description={uiAttribute("确认这位助手可以在下列范围内使用这些能力。")} theme={theme} onClose={()=>{if(!saving)setReview(null)}} className="ln-room-dialog"><div className="ln-room-content">{review&&<>{review.entries.length>0&&<FormMessage error>{hookRiskWarning()}</FormMessage>}{highRiskToConfirm(items,catalog?.items??[]).map(item=><div className="ln-review-card" key={itemKey(item)}><h3>{item.name}</h3><p>{item.note||uiAttribute('可能执行命令或访问外部服务。')}</p></div>)}{review.entries.map(entry=><div className="ln-review-card" key={entry.id}><h3>{entry.name}</h3><HookScopeSummary scope={entry.scope}/><pre>{entry.body}</pre></div>)}{error&&<FormMessage error>{error}</FormMessage>}<footer className="ln-form-actions"><button type="button" className="ln-action" disabled={saving} onClick={()=>setReview(null)}>{<UiText zh={"取消"} />}</button><button type="button" className="ln-action is-primary" disabled={saving} onClick={()=>{void submit(review)}}>{saving?<UiText zh="保存中…"/>:<UiText zh={"确认并保存"} />}</button></footer></>}</div></SurfaceDialog>
  </section>
}
