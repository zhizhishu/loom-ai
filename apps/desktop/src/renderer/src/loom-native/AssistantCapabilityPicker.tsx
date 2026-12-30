import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { BusinessEnvironment } from '../business-environment'
import { itemKey, selectRefusal, type CapabilityCatalog, type CapabilityKind } from '../member-catalog-model'
import { createCapabilityPort, setSkillMetadata, type HubDraft } from './capability-service'
import { inspectNativeImport, commitNativeImport, type NativeImportReview } from './native-import-service'
import { hostFeatureError, type NativeCapability, type NativeCatalog } from './host-services'
import { CapabilityDraftFields } from './CapabilityHubPanels'
import { ChoiceMenu, FormMessage, SurfaceDialog } from './Controls'
import { McpConnections } from './McpConnections'
import { ownerAdminPort } from './settings-navigation'
import { McpBadges, useManagedMcp } from './CapabilityLibrary'
import { hookRunSupport } from './CapabilityPanel'
import { hookRiskWarning, sourceStateLabel, sourceExplanation, sourceTotals, discoveryExplanation } from './native-source-presentation'
import { Icon, type IconName } from './icons'
import { loadedSkillAssignments, matchesVisibility, scopeChoicesFor, scopeLabel, skillScopePatch, visibilityChoices, type SkillAssignments } from './capability-scope'
import { SkillAssignmentEditor, useSkillAssignmentAgents } from './SkillAssignmentEditor'
import { UiText, uiAttribute } from '../interface-language'

const KINDS: { id: CapabilityKind; label: string; icon: IconName; hint: string }[] = [
  { id:'skill', label:'技能', icon:'bulb', hint:'助手可以反复使用的工作方法' },
  { id:'mcp', label:'工具（MCP）', icon:'globe', hint:'连接浏览器、文件和外部服务' },
  { id:'rule', label:'规则', icon:'file', hint:'项目约定和工作习惯' },
  { id:'hook', label:'Hooks', icon:'branch', hint:'在指定事件发生时运行命令' }
]
const RUNTIME_NAMES: Record<string,string> = { 'claude-code-cli':'Claude Code', 'codex-cli':'Codex', 'deepseek-harness':'DSH', pi:'Pi' }

/** One place to discover, inspect, import and select. Selection remains a draft. */
export function AssistantCapabilityPicker({ environment, catalogAgentId, runtime, remote = false, initialKind = 'skill', embedded = false,
  selectedKeys, onSelection, theme = 'day', disabled = false, threadId, onBusyChange, onCatalogue, draftAssistant = false }: {
  environment: BusinessEnvironment; catalogAgentId: string | null; runtime: string | null
  /** The assistant runs on a remote computer; remote Pi does not execute local Hooks. */
  remote?: boolean
  initialKind?: CapabilityKind
  /** Rendered inside a host surface: the host supplies the heading and fixes the capability kind (no kind tabs). */
  embedded?: boolean
  selectedKeys: string[]; onSelection(keys: string[]): void; theme?: 'day' | 'night'; disabled?: boolean; threadId?: string; draftAssistant?: boolean
  onBusyChange?(busy: boolean): void; onCatalogue?(catalog: CapabilityCatalog): void
}) {
  const port = useMemo(() => createCapabilityPort(environment.client,threadId),[environment.client,threadId])
  const [catalog,setCatalog] = useState<CapabilityCatalog | null>(null)
  const [native,setNative] = useState<NativeCatalog | null>(null)
  const [ruleDraft,setRuleDraft] = useState<HubDraft | null>(null)
  const [kind,setKind] = useState<CapabilityKind>(initialKind)
  const [visibility,setVisibility] = useState('all')
  const [query,setQuery] = useState('')
  const [loading,setLoading] = useState(true)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [scanError,setScanError] = useState('')
  const [notice,setNotice] = useState('')
  const [review,setReview] = useState<NativeImportReview | null>(null)
  const [connections,setConnections] = useState(false)
  const canManageMcp = Boolean(environment.desktop || ownerAdminPort(environment.admin))
  const [importOpen,setImportOpen] = useState(false)
  const [importView,setImportView] = useState<'menu' | 'native'>('menu')
  const [skillVersions,setSkillVersions] = useState<Record<string,number>>({})
  const [skillAssignments,setSkillAssignments] = useState<Record<string,SkillAssignments>>({})
  const { agents: assignmentAgents, error: assignmentAgentsError } = useSkillAssignmentAgents(environment.client)
  const generation = useRef(0)
  const catalogueCallback = useRef(onCatalogue)
  catalogueCallback.current = onCatalogue
  const chosen = useRef(selectedKeys)
  chosen.current = selectedKeys
  const load = useCallback(async () => {
    const ticket=++generation.current
    setLoading(true);setError('');setScanError('')
    const [library, found] = await Promise.allSettled([
      catalogAgentId ? port.read(catalogAgentId) : Promise.resolve(null),
      environment.workbench ? environment.workbench.catalog(threadId) : Promise.reject(new Error(uiAttribute('读不到客户端设置，请到「设置 › AI 引擎」检查连接')))
    ])
    if(ticket!==generation.current)return
    if(library.status==='fulfilled'){setCatalog(library.value);if(library.value)catalogueCallback.current?.(library.value)}else setError(hostFeatureError(library.reason))
    if(found.status==='fulfilled')setNative(found.value);else {setNative(null);setScanError(hostFeatureError(found.reason))}
    setLoading(false)
  },[catalogAgentId,environment.workbench,port,threadId])
  useEffect(()=>{void load();return()=>{generation.current++}},[load])
  const refreshLibraryMetadata = useCallback(async () => {
    const rows = await port.listLibrary()
    const versions: Record<string, number> = {}
    const assignments: Record<string, SkillAssignments> = {}
    for (const row of rows) {
      versions[row.id] = row.version
      versions[`library:${row.id}`] = row.version
      const loaded = loadedSkillAssignments(row.assignedAgentIds)
      assignments[row.id] = loaded
      assignments[`library:${row.id}`] = loaded
    }
    setSkillVersions(versions)
    setSkillAssignments(assignments)
  }, [port])
  useEffect(() => { void refreshLibraryMetadata().catch(() => {}) }, [refreshLibraryMetadata])
  useEffect(()=>{onBusyChange?.(busy);return()=>{onBusyChange?.(false)}},[busy,onBusyChange])
  const selected = new Set(selectedKeys)
  const needle=query.trim().toLocaleLowerCase()
  const matches=(name:string,note:string)=>!needle||`${name} ${note}`.toLocaleLowerCase().includes(needle)
  const library=(catalog?.items??[]).filter(item=>!(item.kind==='skill'&&item.source==='工具箱')&&item.kind===kind&&(item.kind!=='skill'||matchesVisibility(item.visibilityScope,visibility))&&matches(item.name,item.note))
  const nativeItems=(native?.items??[]).filter(item=>item.kind===kind&&matches(item.name,item.sourcePath))
  const mcp = useManagedMcp(environment.client, kind === 'mcp' && !importOpen && !!catalog, catalog)
  const support=hookRunSupport(runtime, remote ? 'remote' : 'local')
  const hookNotice=kind==='hook'&&support!=='local'?(support==='remote'?'远程主机暂不支持':'暂不支持'):''
  const toggle=(key:string)=>onSelection(selected.has(key)?selectedKeys.filter(value=>value!==key):[...selectedKeys,key])
  const changeScope=async(item:import('../member-catalog-model').CapabilityItem,value:string)=>{
    const version=skillVersions[item.id]
    const skillId=item.id.startsWith('library:')?item.id.slice('library:'.length):item.id
    if(version===undefined||busy||disabled)return
    const scope=value as import('@contracts').SkillVisibilityScope
    const patch=skillScopePatch(scope,skillAssignments[item.id]??null)
    if(!patch){setError(uiAttribute('暂时读不到已选助手，请刷新后再修改'));return}
    setBusy(true);setError('');setNotice('')
    try{
      await setSkillMetadata(environment.client,skillId,version,patch)
      await Promise.all([load(),refreshLibraryMetadata()])
      setNotice(uiAttribute('可见范围已保存'))
    }catch(cause){setError(hostFeatureError(cause))}finally{setBusy(false)}
  }
  const changeAssignments=async(item:import('../member-catalog-model').CapabilityItem,next:readonly string[])=>{
    const version=skillVersions[item.id]
    const skillId=item.id.startsWith('library:')?item.id.slice('library:'.length):item.id
    if(version===undefined||busy||disabled)return
    setBusy(true);setError('');setNotice('')
    try{
      await setSkillMetadata(environment.client,skillId,version,{visibilityScope:'assigned',assignedAgentIds:[...next]})
      await Promise.all([load(),refreshLibraryMetadata()])
      setNotice(uiAttribute('已保存所选助手'))
    }catch(cause){setError(hostFeatureError(cause))}finally{setBusy(false)}
  }
  const inspect=async(item:NativeCapability)=>{
    if(busy||disabled)return
    setBusy(true);setError('');setNotice('')
    try{setReview(await inspectNativeImport(environment,item,threadId))}catch(cause){setError(hostFeatureError(cause))}finally{setBusy(false)}
  }
  const importItem=async(name?:string)=>{
    if(!review||busy)return
    setBusy(true);setError('')
    try{
      const result=await commitNativeImport(environment,review,name,threadId)
      await load()
      if (review.candidate.kind === 'hook') {
        setNotice(uiAttribute('Hook 已保存，未勾选也未执行。启用前请核对命令和执行范围。'))
      } else if (review.candidate.kind === 'mcp') {
        setConnections(true)
        setNotice(uiAttribute('连接已保存，请先在下方启用再勾选'))
      } else {
        if (result.selectionKey) onSelection([...new Set([...chosen.current,result.selectionKey])])
        setNotice(uiAttribute('已导入并勾选，保存助手后生效'))
      }
      setReview(null)
    }catch(cause){setError(hostFeatureError(cause))}finally{setBusy(false)}
  }
  const browse=async()=>{
    if(busy||disabled)return
    setBusy(true);setError('')
    try{
      const folder=await environment.selectWorkspaceDirectory()
      if(!folder)return
      const inspection=await port.inspectSkill(folder.projectPath)
      const first=inspection.candidates[0]
      if(!first)throw new Error(inspection.rejectedCandidates[0]?.message||uiAttribute('这个文件夹里没有可导入的 SKILL.md'))
      setReview({candidate:{sourceId:'user-picked-directory',kind:'skill',name:first.name,runtime:(runtime||'pi') as NativeCapability['runtime'],sourceScope:'user',sourcePath:folder.projectPath,digest:first.contentDigest,importable:true},commandId:crypto.randomUUID(),inspection})
    }catch(cause){setError(hostFeatureError(cause))}finally{setBusy(false)}
  }
  return <section className="ln-assistant-cap-picker" aria-label={uiAttribute("发现并选择助手能力")}>
    {!embedded&&<div className="ln-onboarding-section-head"><div><h3>{<UiText zh={"选择助手能力"} />}</h3><p>{<UiText zh={"从能力库选择或从电脑导入，保存助手后生效"} />}</p></div><button type="button" className="ln-action" disabled={busy||loading||disabled} onClick={()=>{void load()}}><Icon name="refresh" size={14}/>{<UiText zh={"刷新"} />}</button></div>}
    {importOpen
      ? <>
          {kind === 'hook' && <FormMessage error>{hookRiskWarning()}</FormMessage>}
          {importView==='menu'
            ? <>
                <div className="ln-onboarding-section-head"><div><h3>{<UiText zh={"导入"} />}</h3><p>{<UiText zh={"从 Claude Code 等客户端导入已有的配置"} />}</p></div><button type="button" className="ln-action" disabled={busy} onClick={()=>setImportOpen(false)}><Icon name="left" size={14}/>{<UiText zh={"返回"} />}</button></div>
                <footer className="ln-form-actions">{kind==='skill'&&<button type="button" className="ln-action" disabled={busy||disabled} onClick={()=>{setImportOpen(false);void browse()}}><Icon name="files" size={14}/>{<UiText zh={"从文件夹导入"} />}</button>}<button type="button" className="ln-action is-primary" disabled={busy||disabled} onClick={()=>{setImportView('native');if(!native&&!loading)void load()}}><Icon name="computer" size={14}/>{<UiText zh={"从本机客户端导入"} />}</button></footer>
              </>
            : <>
                <div className="ln-onboarding-section-head"><h3>{<UiText zh={"从本机客户端导入"} />}</h3><button type="button" className="ln-action" disabled={busy} onClick={()=>setImportView('menu')}><Icon name="left" size={14}/>{<UiText zh={"返回"} />}</button></div>
                <div className="ln-picker-group">
                  <div className="ln-picker-source-line"><Icon name="computer" size={14}/><span>{native?.home?.root?<UiText zh={"这台电脑"} />:<UiText zh={"已连接的电脑"} />}{native?` · ${uiAttribute("发现 {0} 项", native.items.length)}`:''}</span><details className="ln-cap-detail"><summary>{<UiText zh={"读取范围"} />}</summary><p>{native?.home?.root||<UiText zh={"只查看已连接电脑上的客户端设置"} />}</p>{native?.sources?.filter(item=>item.kind===kind||item.kind==='config').map((item,index)=><p key={index}><strong>{RUNTIME_NAMES[item.runtime]||item.runtime} · {sourceStateLabel(item)}</strong><br/>{sourceExplanation(item)}{item.path!=='<declared>'&&<><br/><span>{item.path}</span></>}</p>)}{native?.errors.map((item,index)=><p key={'error-'+index}>{item.runtime?RUNTIME_NAMES[item.runtime]||item.runtime:uiAttribute('这台电脑')} · {discoveryExplanation(item.code)}</p>)}</details></div>
                  {scanError&&<FormMessage error>{scanError}</FormMessage>}
                  {native?.sources&&sourceTotals(native).needsAttention>0&&<FormMessage>{uiAttribute("有 {0} 个位置读不到，可在「读取范围」里查看原因", sourceTotals(native).needsAttention)}</FormMessage>}
                  {nativeItems.map(item=><article className="ln-picker-row is-native" key={item.sourceId}><Icon name={KINDS.find(row=>row.id===kind)!.icon} size={18}/><span><strong>{item.name}</strong><small>{RUNTIME_NAMES[item.runtime]||item.runtime} · {item.sourceScope==='project'?uiAttribute('当前项目'):uiAttribute('个人配置')}</small><details className="ln-cap-detail"><summary>{<UiText zh={"详情"} />}</summary><p>{item.sourcePath}</p><p>{item.import?.reason||uiAttribute('导入到 LOOM 不会修改原文件')}</p></details></span><button type="button" className="ln-action" disabled={busy||disabled||!item.importable} onClick={()=>{setImportOpen(false);void inspect(item)}}>{item.importable?<UiText zh={"检查并导入"} />:<UiText zh={"仅限原客户端"} />}</button></article>)}
                  {!nativeItems.length&&!scanError&&!loading&&<p className="ln-picker-empty">{needle?<UiText zh={"本机没有匹配的结果"} />:<UiText zh={"客户端里没有这类能力"} />}</p>}
                  {native?.truncated.limitHit&&<FormMessage>{<UiText zh={"文件较多，只显示了部分结果"} />}</FormMessage>}
                </div>
              </>}
          {error&&<FormMessage error>{error}</FormMessage>}
        </>
      : <>
          {!embedded&&<nav className="ln-cap-kind-tabs" aria-label={uiAttribute("能力类型")}>{KINDS.map(entry=><button type="button" key={entry.id} className={kind===entry.id?'is-selected':''} aria-pressed={kind===entry.id} onClick={()=>{setKind(entry.id);setConnections(false)}}><Icon name={entry.icon} size={17}/><span>{uiAttribute(entry.label)}</span><small>{selectedKeys.filter(key=>key.startsWith(entry.id+':')).length}</small></button>)}</nav>}
          {hookNotice?<p className="ln-picker-empty">{support==='remote'?<UiText zh={"远程主机暂不支持"} />:<UiText zh={"暂不支持"} />}</p>:<>
            <div className="ln-picker-filter"><label className="ln-cap-search"><Icon name="search" size={14}/><input value={query} onChange={event=>setQuery(event.target.value)} placeholder={uiAttribute("搜索名称或来源")} aria-label={uiAttribute("搜索可选能力")}/></label><button type="button" className="ln-action" disabled={busy||loading||disabled} onClick={()=>{setImportView('menu');setImportOpen(true)}}><Icon name="plus" size={14}/>{<UiText zh={"导入"} />}</button></div>
            {kind==='rule'&&<button type="button" className="ln-action" disabled={disabled||busy||loading} onClick={()=>{setError('');setRuleDraft({name:'',description:'',body:''})}}><Icon name="plus" size={14}/><UiText zh="新建规则"/></button>}
            {kind==='skill'&&<ChoiceMenu label={uiAttribute("技能可见范围")} value={visibility} onChange={setVisibility} theme={theme} choices={visibilityChoices()}/>}
            {kind==='skill'&&assignmentAgentsError&&<FormMessage error>{assignmentAgentsError}</FormMessage>}
            {kind === 'mcp' && mcp.error && <FormMessage error>{mcp.error}</FormMessage>}
            {error&&<FormMessage error>{error}</FormMessage>}{notice&&<FormMessage>{notice}</FormMessage>}
            {loading?<p className="ln-inspector-empty">{<UiText zh={"正在读取能力库和本机客户端…"} />}</p>:<>
              <div className="ln-picker-group"><h4>{<UiText zh={"可选能力"} />} <span>{library.length}</span></h4>{library.map(item=>{
                const key=itemKey(item), isSelected=selected.has(key)
                const missingScope=!draftAssistant&&selectRefusal({...item,selected:isSelected})==='hook-scope'
                const unsupported=!draftAssistant&&item.kind==='hook'&&runtime!==null&&!!item.hookDefinition&&item.hookDefinition.reviewScope.adapterKind!==runtime
                return <div key={key} data-mcp-id={item.kind === 'mcp' ? item.id : undefined}><label className={`ln-picker-row${isSelected?' is-selected':''}`}><input type="checkbox" checked={isSelected} disabled={disabled||busy||!isSelected&&((!!item.sourceError&&!(draftAssistant&&item.kind==='hook'))||unsupported||missingScope)} onChange={()=>toggle(key)}/><span><strong>{item.name}{item.risk==='high'&&<i>{<UiText zh={"需确认"} />}</i>}</strong><small>{draftAssistant&&item.kind==='hook'?uiAttribute('勾选不会运行命令。创建助手时还需确认引擎、命令和执行范围。'):item.sourceError|| (missingScope?uiAttribute('请先在助手对话里确认工作目录，再启用'):unsupported?uiAttribute('这个 Hook 来自其他引擎，请重新确认执行范围'):item.note||item.source||uiAttribute(KINDS.find(row=>row.id===kind)?.hint??''))}</small>{item.kind === 'mcp' && <McpBadges connection={mcp.rows?.get(item.id)}/>}</span><span className="ln-picker-state" onClick={event=>event.stopPropagation()}>{item.kind==='skill'&&skillVersions[item.id]!==undefined?<ChoiceMenu label={uiAttribute('{0} 的可见范围',item.name)} value={item.visibilityScope??'private'} theme={theme} choices={scopeChoicesFor(item.visibilityScope)} onChange={value=>{void changeScope(item,value)}}/>:item.kind==='mcp' ? null : scopeLabel(item.visibilityScope)}{item.kind !== 'mcp' && ' · '}{isSelected?uiAttribute('已选'):uiAttribute('库内')}</span></label>{item.kind==='skill'&&item.visibilityScope==='assigned'&&skillVersions[item.id]!==undefined&&<SkillAssignmentEditor skillName={item.name} agents={assignmentAgents} selected={skillAssignments[item.id]??null} disabled={disabled||busy} onChange={next=>{void changeAssignments(item,next)}}/>}</div>
              })}{!library.length&&<p className="ln-picker-empty">{needle?<UiText zh={"没有匹配的能力"} />:<UiText zh={"暂无可选能力，点「导入」从电脑添加"} />}</p>}</div>
            </>}
            <div className="ln-picker-actions">{kind==='mcp'&&<button type="button" className="ln-action" aria-expanded={connections} onClick={()=>setConnections(value=>!value)}><Icon name="globe" size={15}/>{connections?uiAttribute('收起连接设置'):uiAttribute('添加或管理 MCP 连接')}</button>}<small>{selectedKeys.length} {<UiText zh={"项已选 · 保存后分配"} />}</small></div>
          </>}
          {connections&&<div className="ln-picker-connection"><McpConnections client={environment.client} canManage={canManageMcp} canProbe={canManageMcp} theme={theme} onChanged={()=>{void load()}}/></div>}
        </>}
    <SurfaceDialog open={!!ruleDraft} title={uiAttribute('新建规则')} theme={theme} onClose={()=>{if(!busy)setRuleDraft(null)}} className="ln-room-dialog">
      {ruleDraft && <form className="ln-room-content" onSubmit={async event=>{
        event.preventDefault()
        if(busy||disabled||!ruleDraft.name.trim()||!ruleDraft.body.trim())return
        setBusy(true);setError('')
        try{
          await port.putRule({id:null,name:ruleDraft.name,note:ruleDraft.description,body:ruleDraft.body,scope:'cloud'})
          setRuleDraft(null);setQuery('');await load()
          setNotice(uiAttribute('规则已保存，可勾选后分配给助手。'))
        }catch(cause){setError(hostFeatureError(cause))}finally{setBusy(false)}
      }}>
        <CapabilityDraftFields kind="rule" draft={ruleDraft} onChange={setRuleDraft} busy={busy}/>
        {error&&<FormMessage error>{error}</FormMessage>}
        <footer className="ln-form-actions"><button className="ln-action is-primary" type="submit" disabled={busy||disabled||!ruleDraft.name.trim()||!ruleDraft.body.trim()}><UiText zh="保存"/></button></footer>
      </form>}
    </SurfaceDialog>
    <SurfaceDialog open={!!review} title={uiAttribute("确认导入")} description={uiAttribute("只保存到 LOOM，不执行命令，也不修改原设置")} theme={theme} onClose={()=>{if(!busy)setReview(null)}} className="ln-room-dialog"><div className="ln-room-content">
      {review&&<><h3>{review.candidate.name}</h3><p className="ln-native-help">{review.candidate.sourcePath}</p>
        {review.inspection?review.inspection.candidates.map(candidate=><div className="ln-review-card" key={candidate.name}><h4>{candidate.name}</h4><p>{candidate.description}</p><small>{candidate.fileCount} {<UiText zh={"个文件 ·"} />} {candidate.totalBytes} {<UiText zh={"字节"} />}</small><button type="button" className="ln-action is-primary" disabled={busy||candidate.importAction==='official_conflict'} onClick={()=>{void importItem(candidate.name)}}>{busy?uiAttribute('处理中…'):candidate.importAction==='update'?uiAttribute('确认更新并选择'):uiAttribute('导入并选择')}</button></div>)
          : <>
            {review.candidate.kind === 'hook' ? <FormMessage error>{hookRiskWarning()}</FormMessage>
              : <p>{review.candidate.kind === 'mcp' ? uiAttribute('连接默认停用，登录并启用后再勾选') : uiAttribute('核对规则后再导入，保存助手后生效')}</p>}
            {review.preview?.content?.text&&<pre className="ln-picker-preview">{review.preview.content.text}</pre>}
            <footer className="ln-form-actions">
              <button type="button" className="ln-action" onClick={()=>setReview(null)} disabled={busy}>{uiAttribute('返回')}</button>
              <button type="button" className="ln-action is-primary" disabled={busy} onClick={()=>{void importItem()}}>
                {busy ? uiAttribute('处理中…') : review.candidate.kind==='mcp' ? uiAttribute('仅保存连接')
                  : review.candidate.kind==='hook' ? uiAttribute('仅保存，不启用') : uiAttribute('导入并选择')}
              </button>
            </footer>
          </>}
        {error&&<FormMessage error>{error}</FormMessage>}
      </>}
    </div></SurfaceDialog>
  </section>
}
