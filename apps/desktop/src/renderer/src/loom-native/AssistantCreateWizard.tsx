import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentProfile, MemberRuntimeConfiguration } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import type { HookReviewSnapshot } from '../member-catalog-model'
import { Avatar } from './Avatar'
import { Icon } from './icons'
import { ChoiceMenu, FormMessage, SurfaceDialog } from './Controls'
import { AssistantCreateRejected, assistantRuntimeAvailabilityLabel, assistantRuntimeSetupDefaults, assistantRuntimeZones, piPurgeNeedsFileGrant, readAssistant, readAssistantRuntimeOptions, withPiPurgeFileGrant, type AssistantRuntimeOption } from './assistant-service'
import { ASSISTANT_ROLE_STARTERS, type AssistantRoleStarter } from './assistant-starters'
import { AssistantCapabilityPicker } from './AssistantCapabilityPicker'
import { AssistantAvatarPicker } from './AssistantAvatarPicker'
import { restoredAssistantAvatarRef } from './assistant-avatar'
import { assistantSetupErrorParts, finishAssistantSetup, newSetupAttempt, setupProblemList, setupProblemStep, setupSignature, type AssistantSetupAttempt, type AssistantSetupDraft } from './assistant-onboarding'
import './assistant-wizard.css'
import { presentErrorMessage } from '../error-message'
import { UiText, uiAttribute, useInterfaceLanguage } from '../interface-language'

// 流程参考 Mikka@250d245159ca82b8879ffa5fc7b0c5a2d78e2f1d：只借鉴「先起名字和可选头像，其余稍后」
// 的创建顺序，没有任何上游源码。两个已核实的事实：Mikka 公开的 new-bot 只是 throw 占位
// （components/slots/new-bot.tsx：UI_SLOT_REQUIRES_OFFICIAL_CLIENT），不能复用；其 TS server 的
// createOwnedBot 往 Mikka 自己的 Postgres 表写 id/name/color/shape/model/repository（lib/bot-create.ts），
// 与 LOOM 的 members.create Rust 命令表结构不兼容。所以创建仍然只走 finishAssistantSetup：
// members.create → members.runtime.set → 能力保存 → createRoom，幂等与回执保持原样。
const STEPS = ['身份','形象','配置引擎','选择能力','工作区域','准备完成']
const RUNTIME_MARKS: Record<string,string> = { 'claude-code-cli':'C', 'codex-cli':'◧', 'deepseek-harness':'D', pi:'π' }
const DRAFT_KEY = 'loom.assistant.onboarding.v1'
const ATTEMPT_KEY = 'loom.assistant.onboarding.attempt.v1'
function readAttempt(draft: AssistantSetupDraft): AssistantSetupAttempt | null {
  try { const value = JSON.parse(sessionStorage.getItem(ATTEMPT_KEY) || 'null'); return value?.signature === setupSignature(draft) && typeof value.createCommandId === 'string' && typeof value.runtimeCommandId === 'string' && typeof value.roomCommandId === 'string' ? value as AssistantSetupAttempt : null } catch { return null }
}
function clearRecovery(): void { try { sessionStorage.removeItem(DRAFT_KEY); sessionStorage.removeItem(ATTEMPT_KEY) } catch { /* storage can be refused */ } }
/**
 * Recover the draft without inventing a new identity: current controlled avatar
 * refs stay untouched, while retired built-in or malformed refs are dropped.
 * The stored retry signature is checked against this exact recovered draft.
 */
export function recoverAssistantDraft(saved: unknown): AssistantSetupDraft | null {
  if (!saved || typeof saved !== 'object') return null
  const value = saved as Partial<AssistantSetupDraft>
  if (!value.identity || typeof value.identity.name !== 'string' || !Array.isArray(value.capabilityKeys)) return null
  return { ...(value as AssistantSetupDraft), avatarRef:restoredAssistantAvatarRef(value.avatarRef) }
}
/** One gate for step navigation and submission while any save is still in flight. */
export function assistantWizardBusy(activity: { busy:boolean; importBusy:boolean; avatarBusy?:boolean }): boolean {
  return activity.busy||activity.importBusy||activity.avatarBusy===true
}

export function AssistantCreateWizard({ environment, agents, theme, onCreated, onDirtyChange, onBusyChange, onOpenConnections }: {
  environment: BusinessEnvironment; agents: AgentProfile[]; theme: 'day' | 'night'
  onCreated(agent: AgentProfile, threadId: string | null): Promise<void> | void
  onDirtyChange(dirty: boolean): void; onBusyChange(busy: boolean): void; onOpenConnections?(): void
}) {
  const [step,setStep] = useState(0)
  const [starter,setStarter] = useState<string | null>(null)
  const [draft,setDraft] = useState<AssistantSetupDraft>(()=>{
    try{const saved=recoverAssistantDraft(JSON.parse(sessionStorage.getItem(DRAFT_KEY)||'null'));if(saved)return saved}catch{/* no recovery available */}
    // 首屏只有名字：运行端/能力/工作区默认空白待补。
    return {identity:{name:'',role:'',purpose:'',style:[]},avatarRef:null,runtime:null,capabilityKeys:[],workspace:null,openConversation:true}
  })
  const [options,setOptions] = useState<AssistantRuntimeOption[]>([])
  const [loading,setLoading] = useState(true)
  const [busy,setBusy] = useState(false)
  const [importBusy,setImportBusy] = useState(false)
  const [avatarBusy,setAvatarBusy] = useState(false)
  const pending = assistantWizardBusy({busy,importBusy,avatarBusy})
  const [touched,setTouched] = useState(false)
  const [error,setError] = useState('')
  // 运行端读取失败不当成首屏错误：只在用户真的进了运行方式步骤时呈现。
  const [runtimeError,setRuntimeError] = useState('')
  const [message,setMessage] = useState('')
  const [review,setReview] = useState<{snapshot:HookReviewSnapshot;names:string[];draft:AssistantSetupDraft} | null>(null)
  const [acknowledged,setAcknowledged] = useState(false)
  const attempt = useRef<AssistantSetupAttempt | null>(readAttempt(draft))
  const [locked,setLocked] = useState(() => attempt.current !== null)
  const ticket = useRef(0)
  const bodyRef = useRef<HTMLDivElement>(null)
  const focusedStep = useRef(step)
  const catalogAgentId = agents.find(agent=>agent.presence==='present'&&!agent.removedAt)?.agentId??null
  const selectedOption=options.find(option=>option.kind===draft.runtime?.adapterKind)
  const zones=assistantRuntimeZones(options)
  // Pi is LOOM's built-in primary assistant. Its absence is a connection problem the
  // user can act on, not a silently greyed-out row nobody can explain.
  const piMissing=!loading&&options.some(option=>option.kind==='pi'&&!option.usable)
  const interfaceLanguage = useInterfaceLanguage()
  const existingNames = locked ? [] : agents.map(agent=>agent.displayName)
  const problems = setupProblemList(draft, existingNames)
  const identityProblems = draft.identity.name.trim() ? problems.filter(issue=>issue.field==='identity') : []
  const identityBlocked = !draft.identity.name.trim() || identityProblems.length > 0
  useEffect(() => { if (locked) setStep(STEPS.length - 1) }, [])
  const dangerous=selectedOption?.permissionOptions.filter(item=>item.risk!=='normal')??[]
  // 只有运行方式步骤会拿运行端当门槛；深链留在该步的 Hook 范围问题也不会跑去堵住首屏。
  const nextBlocked = step===2&&!draft.runtime
  const reviewBlocked = dangerous.length>0&&!acknowledged
  const markImportBusy=useCallback((value:boolean)=>setImportBusy(value),[])
  const patch=(value:Partial<AssistantSetupDraft>)=>{if(locked)return;setDraft(current=>({...current,...value}));setTouched(true);setError('');setMessage('');setAcknowledged(false)}
  useEffect(()=>{onDirtyChange(touched||locked);return()=>onDirtyChange(false)},[touched,locked,onDirtyChange])
  useEffect(()=>{onBusyChange(pending);return()=>onBusyChange(false)},[pending,onBusyChange])
  useEffect(()=>{
    if(focusedStep.current===step)return
    focusedStep.current=step
    const frame=requestAnimationFrame(()=>{
      const root=bodyRef.current
      const target=root?.querySelector<HTMLElement>('input:not([disabled]),textarea:not([disabled]),button:not([disabled]),summary')
      ;(target??root)?.focus({preventScroll:true})
    })
    return()=>cancelAnimationFrame(frame)
  },[step])
  useEffect(()=>{if(touched&&!locked){try{sessionStorage.setItem(DRAFT_KEY,JSON.stringify(draft))}catch{/* keep in-memory draft */}}},[draft,touched,locked])
  const readOptions=useCallback(async()=>{const generation=++ticket.current;setLoading(true);setRuntimeError('');try{const value=await readAssistantRuntimeOptions(environment.client);if(generation===ticket.current)setOptions(value)}catch(cause){if(generation===ticket.current)setRuntimeError(cause instanceof Error?cause.message:uiAttribute('无法读取 AI 引擎。'))}finally{if(generation===ticket.current)setLoading(false)}},[environment.client])
  useEffect(()=>{void readOptions();return()=>{ticket.current++}},[readOptions])
  const chooseRuntime=(option:AssistantRuntimeOption)=>{
    if(!option.usable||!option.defaults||locked)return
    // A new assistant starts from the installation's own defaults. The single Pi
    // exception is documented in assistantRuntimeSetupDefaults: an absent `native`
    // file policy would make Pi Purge Append unsavable afterwards.
    const value=assistantRuntimeSetupDefaults(option)
    if(!value)return
    if(option.installation?.snapshot?.permissionSchemaVersion!==undefined)value.permissions.schemaVersion=option.installation.snapshot.permissionSchemaVersion
    patch({runtime:value})
  }
  const chooseWorkspace=async()=>{setBusy(true);setError('');try{const value=await environment.selectWorkspaceDirectory();if(value)patch({workspace:value})}catch(cause){setError(cause instanceof Error?cause.message:uiAttribute('无法读取当前连接电脑的目录。'))}finally{setBusy(false)}}
  const setModel=(id:string)=>{
    if(!draft.runtime)return
    const choice=selectedOption?.models.find(item=>item.id===id)
    const source = choice?.runtimeMetadata?.dshSource
    const runtime:MemberRuntimeConfiguration={...draft.runtime,model:id==='__default'?{mode:'runtime_default'}:{mode:'explicit',modelId:id,options:Object.fromEntries((choice?.options??[]).filter(item=>item.defaultValue!==null).map(item=>[item.key,item.defaultValue])),...(source === 'native' || source === 'web' ? { dshSource:source } : {})}}
    patch({runtime})
  }
  const chooseStarter=(item:AssistantRoleStarter)=>{
    if(locked)return
    if(starter===item.id){setStarter(null);patch({identity:{...draft.identity,role:'',purpose:'',style:[]}});return}
    setStarter(item.id)
    // 起点只填职责描述：不碰名字，也不带任何头像归属或权限。
    patch({identity:{...draft.identity,role:uiAttribute(item.role),purpose:uiAttribute(item.purpose),style:item.style.map(value=>uiAttribute(value))}})
  }
  const persistAttempt = (value: AssistantSetupAttempt, source: AssistantSetupDraft) => {
    try { sessionStorage.setItem(DRAFT_KEY, JSON.stringify(source)); sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify(value)) } catch { /* in-memory replay ids are retained */ }
  }
  const keepPartial = async () => {
    if (!attempt.current?.agentId || pending) return
    setBusy(true); setError('')
    try { const agent = await readAssistant(environment.client,attempt.current.agentId); clearRecovery(); setTouched(false); setLocked(false); await onCreated(agent,null) } catch(cause) { setError(cause instanceof Error ? cause.message : uiAttribute('助手暂时无法读回。')) } finally { setBusy(false) }
  }
  // 提交的总是“本次真正要写的那份草稿”：跳步时也拿同一份去算签名，
  // 保证 commandId 重放与 sessionStorage 里的 draft 一致。
  const submit=async(approved?:HookReviewSnapshot, input?:AssistantSetupDraft)=>{
    if(pending)return
    const target=input??draft
    const targetProblems=setupProblemList(target,existingNames)
    if(targetProblems.length){setError(targetProblems.map(issue=>uiAttribute(issue.message)).join(' '));setStep(setupProblemStep(targetProblems[0].field));return}
    setBusy(true);setError('');setMessage('');setLocked(true)
    setDraft(target)
    attempt.current??=newSetupAttempt(target)
    persistAttempt(attempt.current,target)
    try{
      const result=await finishAssistantSetup(environment,target,attempt.current,approved,value=>persistAttempt(value,target))
      if(result.status==='review'){setReview({snapshot:result.review,names:result.names,draft:target});return}
      setReview(null);setTouched(false);setLocked(false)
      clearRecovery()
      if(result.warning)setMessage(result.warning)
      await onCreated(result.agent,result.threadId)
    }catch(cause){
      setReview(null)
      // Only a durable explicit rejection proves that no identity was created.
      // Lost responses/read-back failures retain the replay key and lock.
      if(cause instanceof AssistantCreateRejected && !attempt.current?.agentId){
        attempt.current=null
        try{sessionStorage.removeItem(ATTEMPT_KEY)}catch{/* preserve the in-memory draft */}
        setLocked(false);setTouched(true);setDraft(current=>({...current,identityOnly:undefined}))
      }
      const parts=assistantSetupErrorParts(cause)
      setError(parts?parts.map(part=>uiAttribute(part.key,...part.params)).join(' '):cause instanceof Error?cause.message:uiAttribute('创建尚未完成，输入和原请求已保留。'))
    }
    finally{setBusy(false)}
  }
  const avatarAgent=useMemo(()=>({agentId:'assistant-draft',displayName:draft.identity.name.trim()||uiAttribute('新'),avatarRef:draft.avatarRef,runtimeConfiguration:draft.runtime}) as AgentProfile,[draft.identity.name,draft.avatarRef,draft.runtime,interfaceLanguage])
  // Same two zones as the Studio: what ships with LOOM first, then programs this computer must already have.
  const runtimeOptionButton=(option:AssistantRuntimeOption)=><button type="button" className={draft.runtime?.adapterKind===option.kind?'is-selected':''} key={option.kind} disabled={!option.usable||pending||locked} onClick={()=>chooseRuntime(option)}><span className={`ln-runtime-mark is-${option.kind}`}>{RUNTIME_MARKS[option.kind]}</span><span><strong>{option.label}</strong><small>{assistantRuntimeAvailabilityLabel(option)}</small></span>{draft.runtime?.adapterKind===option.kind&&<Icon name="check" size={15}/>}</button>
  const count=(kind:string)=>draft.capabilityKeys.filter(key=>key.startsWith(kind+':')).length
  return <div className={`ln-assistant-wizard ${step===0?'is-name-step':''}`}>
    <header className="ln-wizard-heading">{step>0&&<Avatar agent={avatarAgent} name={draft.identity.name} size={44}/>}<div><h3>{<UiText zh={"创建你的助手"} />}</h3><p>{<UiText zh={"先起个名字，其余稍后。"} />}</p></div><span>{step+1} / {STEPS.length}</span></header>
    <ol className="ln-wizard-steps" aria-label={uiAttribute("创建助手步骤")}>{STEPS.map((label,index)=><li key={label} className={step===index?'is-current':index<step?'is-done':''} aria-current={step===index?'step':undefined}><i>{index<step?<Icon name="check" size={12}/>:index+1}</i><span>{uiAttribute(label)}</span></li>)}</ol>
    <div className="ln-wizard-body" ref={bodyRef} tabIndex={-1}>
      {step===0&&<><div className="ln-onboarding-section-head"><div><h3>{<UiText zh={"给它一个名字"} />}</h3><p>{<UiText zh={"AI 引擎、能力、工作区都能稍后配置；起点不会替你授予权限。"} />}</p></div></div>
        <label className="ln-field"><span>{<UiText zh={"名字"} />}</span><input aria-label={uiAttribute("新助手名称")} value={draft.identity.name} maxLength={40} placeholder={uiAttribute("给这个助手起个名字")} disabled={locked} onChange={event=>patch({identity:{...draft.identity,name:event.target.value}})}/><small>{<UiText zh={"填好名字就能继续；头像和其余配置都是可选项。"} />}</small></label>{identityProblems.length>0&&<FormMessage error>{identityProblems.map(issue=>uiAttribute(issue.message)).join(' ')}</FormMessage>}
</>}
      {step===1&&<><div className="ln-onboarding-section-head"><div><h3>{<UiText zh={"给它一个形象"} />}</h3><p>{<UiText zh={"头像和角色都是可选项；不选也能继续。"} />}</p></div></div>
        <section className="ln-settings-card ln-wizard-avatar-open" aria-label={uiAttribute("头像")}><div className="ln-settings-card-head"><div><h3>{<UiText zh={"头像"} />}</h3><p>{<UiText zh={"可选；不选就按助手 ID 自动配一个会动的头像"} />}</p></div></div><AssistantAvatarPicker client={environment.client} value={draft.avatarRef} disabled={locked} onBusyChange={setAvatarBusy} onChange={avatarRef=>patch({avatarRef})}/></section>
        <details className="ln-wizard-optional"><summary>{<UiText zh={"补充角色与沟通方式（可选）"} />}</summary>        <section className="ln-settings-card ln-wizard-persona-open" aria-label={uiAttribute("角色与人格")}><div className="ln-settings-card-head"><div><h3>{<UiText zh={"角色与人格"} />}</h3><p>{<UiText zh={"可选，之后也能改"} />}</p></div></div><div className="ln-starter-grid" role="group" aria-label={uiAttribute("辅助职业起点")}>{ASSISTANT_ROLE_STARTERS.map(item=><button type="button" className={starter===item.id?'is-selected':''} key={item.id} disabled={locked} onClick={()=>chooseStarter(item)}><span><strong>{uiAttribute(item.name)}</strong><small>{item.style.map(value=>uiAttribute(value)).join(' · ')}</small></span>{starter===item.id&&<Icon name="check" size={14}/>}</button>)}</div>
          <div className="ln-field-grid"><label className="ln-field"><span>{<UiText zh={"职责"} />}</span><input aria-label={uiAttribute("新助手职责")} value={draft.identity.role} disabled={locked} onChange={event=>patch({identity:{...draft.identity,role:event.target.value}})}/></label><label className="ln-field"><span>{<UiText zh={"沟通方式"} />}</span><input aria-label={uiAttribute("新助手沟通方式")} value={draft.identity.style.join(uiAttribute('、'))} disabled={locked} onChange={event=>patch({identity:{...draft.identity,style:event.target.value.split(/[、,，]/).map(value=>value.trim()).filter(Boolean)}})}/></label></div><label className="ln-field"><span>{<UiText zh={"它主要帮你做什么"} />}</span><textarea aria-label={uiAttribute("新助手用途")} rows={3} value={draft.identity.purpose} disabled={locked} onChange={event=>patch({identity:{...draft.identity,purpose:event.target.value}})}/></label></section></details></>}
      {step===2&&<><div className="ln-onboarding-section-head"><div><h3>{<UiText zh={"选择 AI 引擎"} />}</h3><p>{<UiText zh={"助手身份保持不变，AI 引擎可以以后更换。"} />}</p></div><button type="button" className="ln-action" disabled={loading} onClick={()=>{void readOptions()}}><Icon name="refresh" size={14}/>{<UiText zh={"重新读取"} />}</button></div>
        <div className="ln-runtime-zones">
          <div className="ln-runtime-zone is-builtin">
            <div className="ln-runtime-zone-head"><strong>{<UiText zh={"内置"} />}</strong><small>{<UiText zh={"开箱即用，主助手默认使用"} />}</small></div>
            <div className="ln-runtime-select-grid" role="group" aria-label={uiAttribute("内置")}>{zones.builtin.map(runtimeOptionButton)}</div>
          </div>
          <div className="ln-runtime-zone">
            <div className="ln-runtime-zone-head"><strong>{<UiText zh={"外接"} />}</strong></div>
            <div className="ln-runtime-select-grid" role="group" aria-label={uiAttribute("外接")}>{zones.external.map(runtimeOptionButton)}</div>
          </div>
        </div>
        {piMissing&&<p className="ln-native-help" role="status">{<UiText zh={"内置主助手需要连接本机 Pi。"} />}<button type="button" className="ln-text-action" onClick={onOpenConnections}>{<UiText zh={"到「设置 › AI 引擎」检查 Pi"} />}</button></p>}
        {loading&&<p className="ln-picker-empty">{<UiText zh={"正在读取当前连接电脑的安装信息…"} />}</p>}
        {runtimeError&&<><FormMessage error>{uiAttribute(presentErrorMessage(runtimeError))}</FormMessage>{presentErrorMessage(runtimeError)!==runtimeError&&<details><summary>{uiAttribute('诊断详情')}</summary><pre>{runtimeError}</pre></details>}</>}
        {draft.runtime&&<><label className="ln-field"><span>{<UiText zh={"模型"} />}</span><ChoiceMenu label={uiAttribute("新助手模型")} theme={theme} disabled={locked} value={draft.runtime.model.mode==='explicit'?draft.runtime.model.modelId:'__default'} onChange={setModel} choices={[{value:'__default',label:uiAttribute('使用 AI 引擎的默认模型'),description:uiAttribute('保留当前连接电脑的原配置，不自动换模型')},...(selectedOption?.models??[]).filter(model=>!model.hidden&&!model.deprecated).map(model=>({value:model.id,label:model.displayName||model.id}))]}/></label>
          <details className="ln-wizard-permissions"><summary>{<UiText zh={"权限与高级选项"} />} <small>{<UiText zh={"沿用此 AI 引擎的真实设置"} />}</small></summary>{selectedOption?.permissionOptions.map(descriptor=><label className="ln-field" key={descriptor.key}><span>{descriptor.label}</span>{descriptor.valueType==='enum'?<ChoiceMenu theme={theme} label={`新助手${descriptor.label}`} disabled={locked||!descriptor.supported} value={JSON.stringify(draft.runtime?.permissions.values[descriptor.key])} onChange={encoded=>patch({runtime:{...draft.runtime!,permissions:{...draft.runtime!.permissions,values:{...draft.runtime!.permissions.values,[descriptor.key]:JSON.parse(encoded)}}}})} choices={descriptor.choices.map(choice=>({value:JSON.stringify(choice.value),label:choice.label}))}/>:<small>{JSON.stringify(draft.runtime?.permissions.values[descriptor.key])}</small>}<small>{descriptor.unsupportedReason||descriptor.description}</small></label>)}<p>{<UiText zh={"“仅一次”与“本会话允许”以 AI 引擎实际提供的选项为准，不自动扩大成永久权限。"} />}</p></details>
          {draft.runtime.adapterKind==='pi'&&<details className="ln-wizard-permissions"><summary>{<UiText zh={"助手人格"} />} <small>{<UiText zh={"默认关闭，只作用于这个助手"} />}</small></summary>
            <label className="ln-field"><span>{<UiText zh={"启用方式"} />}</span><ChoiceMenu theme={theme} label={uiAttribute("新助手人格启用方式")} disabled={locked} value={draft.runtime!.piPurge?.mode??'off'} onChange={value=>patch({runtime:{...draft.runtime!,piPurge:{mode:value as 'off'|'append',persona:draft.runtime!.piPurge?.persona??''}}})} choices={[{value:'off',label:uiAttribute('关闭'),description:uiAttribute('不补充设定')},{value:'append',label:uiAttribute('在原有设定上补充')}]}/></label>
            <label className="ln-field"><span>{<UiText zh={"角色与偏好"} />}</span><textarea aria-label={uiAttribute("新助手人格设定")} rows={4} maxLength={16*1024} disabled={locked} value={draft.runtime!.piPurge?.persona??''} placeholder={uiAttribute("写清这个助手的角色、表达风格和任务偏好")} onChange={event=>patch({runtime:{...draft.runtime!,piPurge:{mode:draft.runtime!.piPurge?.mode??'off',persona:event.target.value}}})}/><small>{uiAttribute("补充设定放在 Pi 原有设定前，并保留原文；{0} 字符。人格不扩大工具与文件授权。", (draft.runtime!.piPurge?.persona??'').length)}</small></label>
            {piPurgeNeedsFileGrant(draft.runtime)&&<div className="ln-review-card"><h3>{<UiText zh={"补充设定需要工作目录文件权限"} />}</h3><p>{<UiText zh={"当前文件权限设置不支持保存补充设定。"} />}</p><details><summary>{uiAttribute('诊断详情')}</summary><code>pi_purge_requires_file_grant</code></details><button type="button" className="ln-action" disabled={locked} onClick={()=>patch({runtime:withPiPurgeFileGrant(draft.runtime!)})}>{<UiText zh={"设为读写工作目录"} />}</button></div>}
          </details>}
        </>}
        <button type="button" className="ln-text-action" onClick={onOpenConnections}>{<UiText zh={"找不到客户端？检查连接与安装"} />}</button>
        <button type="button" className="ln-text-action" disabled={pending||locked} onClick={()=>{patch({runtime:null});setStep(3)}}>{<UiText zh={"先创建身份，稍后配置 AI 引擎"} />}</button>
      </>}
      {step===3&&<div className="ln-settings-card ln-wizard-capability-card"><AssistantCapabilityPicker draftAssistant environment={environment} catalogAgentId={catalogAgentId} runtime={draft.runtime?.adapterKind??null} selectedKeys={draft.capabilityKeys} onSelection={keys=>patch({capabilityKeys:keys})} theme={theme} disabled={locked} onBusyChange={markImportBusy}/></div>}
      {step===4&&<><div className="ln-onboarding-section-head"><div><h3>{<UiText zh={"从哪个工作区域开始"} />}</h3><p>{<UiText zh={"目录由当前连接的电脑提供，不是浏览器所在设备的目录。"} />}</p></div></div><div className="ln-wizard-location"><Icon name="computer" size={28}/><div><strong>{<UiText zh={"当前连接的电脑"} />}</strong><p>{<UiText zh={"新对话使用这个工作区。每项工作仍有独立的授权和执行边界。"} />}</p></div><span>{<UiText zh={"本机"} />}</span></div><div className="ln-workspace-choice"><Icon name="files" size={23}/><span><strong>{draft.workspace?.name||uiAttribute('快速对话工作区')}</strong><small>{draft.workspace?.projectPath||uiAttribute('由当前连接的电脑创建独立工作目录')}</small></span><button type="button" className="ln-action" disabled={pending||locked} onClick={()=>{void chooseWorkspace()}}>{<UiText zh={"选择文件夹"} />}</button></div>{draft.workspace&&<button type="button" className="ln-text-action" disabled={locked} onClick={()=>patch({workspace:null})}>{<UiText zh={"改用快速对话目录"} />}</button>}
        <div className="ln-wizard-location-note"><Icon name="globe" size={19}/><span><strong>{<UiText zh={"在另一台电脑执行"} />}</strong><p>{<UiText zh={"已配对的设备和准备好的远端工作区可在助手的“工作位置”中选择。尚未就绪的设备不会被标成可用。"} />}</p><button type="button" className="ln-text-action" onClick={onOpenConnections}>{<UiText zh={"管理执行设备"} />}</button></span></div><label className="ln-wizard-check"><input type="checkbox" checked={draft.openConversation} disabled={locked} onChange={event=>patch({openConversation:event.target.checked})}/><span>{<UiText zh={"创建后打开一段对话"} />}<small>{<UiText zh={"不会自动发送消息或消耗模型额度。"} />}</small></span></label></>}
      {step===5&&<><div className="ln-wizard-review"><Avatar agent={avatarAgent} name={draft.identity.name} size={58}/><h3>{draft.identity.name}</h3><p>{draft.identity.role}</p><div><span>{<UiText zh={"AI 引擎"} />}</span><strong>{selectedOption?.label||uiAttribute('稍后配置')}</strong></div><div><span>{<UiText zh={"模型"} />}</span><strong>{draft.runtime?.model.mode==='explicit'?draft.runtime.model.modelId:draft.runtime?uiAttribute('引擎默认模型'):uiAttribute('未配置')}</strong></div><div><span>{<UiText zh={"能力"} />}</span><strong>{count('skill')} Skills · {count('mcp')} MCP · {count('rule')} {<UiText zh={"规则 ·"} />} {count('hook')} Hooks</strong></div><div><span>{<UiText zh={"初始工作区"} />}</span><strong title={draft.workspace?.projectPath}>{draft.workspace?.name||uiAttribute('快速对话')}</strong></div></div><p className="ln-wizard-reassurance">{<UiText zh={"创建只保存你的选择。模型运行、电脑接管和高风险工具依然单独授权。"} />}</p>{dangerous.length>0&&<label className="ln-wizard-check"><input type="checkbox" checked={acknowledged} onChange={event=>setAcknowledged(event.target.checked)}/><span>{<UiText zh={"我已核对所选 AI 引擎的权限设置"} />}<small>{dangerous.map(item=>item.label).join(uiAttribute('、'))}{<UiText zh={"。不会替其他助手或当前等待中的操作授权。"} />}</small></span></label>}
        {problems.length>0&&<FormMessage>{problems.map(issue=>uiAttribute(issue.message)).join(' ')}</FormMessage>}{!draft.runtime&&<FormMessage>{<UiText zh={"助手可以加入群聊，但配置 AI 引擎前不能执行模型任务。"} />}</FormMessage>}{locked&&<FormMessage>{<UiText zh={"创建请求已经提交。重试会继续同一个助手，不会重复创建；完成后再修改配置。"} />}</FormMessage>}
      </>}
      {error&&<><FormMessage error>{uiAttribute(presentErrorMessage(error))}</FormMessage>{presentErrorMessage(error)!==error&&<details><summary>{uiAttribute('诊断详情')}</summary><pre>{error}</pre></details>}</>}{locked&&attempt.current?.agentId&&<button type="button" className="ln-text-action" disabled={pending} onClick={()=>{void keepPartial()}}>{<UiText zh={"保留已创建的助手，打开配置继续完善"} />}</button>}{message&&<FormMessage>{message}</FormMessage>}
    </div>
    <footer className="ln-wizard-footer">{step>=3&&<span>{uiAttribute("{0} 项能力已选", draft.capabilityKeys.length)}</span>}{step>0&&<button type="button" className="ln-action" disabled={pending||locked} onClick={()=>{setStep(value=>value-1);setError('')}}>{<UiText zh={"上一步"} />}</button>}{step===0&&<button type="button" className="ln-action is-primary" disabled={pending||locked||identityBlocked} onClick={()=>{setStep(1);setError('')}}>{<UiText zh={"继续"} />}</button>}{step>0&&step<STEPS.length-1&&<button type="button" className="ln-action is-primary" disabled={pending||nextBlocked||locked} onClick={()=>{setStep(value=>value+1);setError('')}}>{<UiText zh={"下一步"} />}</button>}{step===STEPS.length-1&&<button type="button" className="ln-action is-primary" disabled={pending||problems.length>0||reviewBlocked} onClick={()=>{void submit()}}>{pending?uiAttribute('正在保存…'):locked?uiAttribute('继续完成创建'):uiAttribute('创建助手')}</button>}</footer>
    <SurfaceDialog open={review!==null} title={uiAttribute("最后确认能力范围")} description={uiAttribute("助手身份已创建，下面的能力尚未授予。请核对真实正文和执行范围。")} theme={theme} onClose={()=>{if(!pending)setReview(null)}} className="ln-room-dialog"><div className="ln-room-content">{review&&<>{review.names.map(name=><p key={name}>{name} {<UiText zh={"· 高风险能力"} />}</p>)}{review.snapshot.entries.map(entry=><div className="ln-review-card" key={entry.id}><h3>{entry.name}</h3><p>{entry.scope.adapterKind} · {entry.scope.workspaceRoot}</p><pre>{entry.body}</pre></div>)}<footer className="ln-form-actions"><button type="button" className="ln-action" disabled={pending} onClick={()=>{setReview(null);void keepPartial()}}>{<UiText zh={"暂不授权，保留助手"} />}</button><button type="button" className="ln-action is-primary" disabled={pending} onClick={()=>{void submit(review.snapshot,review.draft)}}>{<UiText zh={"确认范围并完成"} />}</button></footer></>}</div></SurfaceDialog>
  </div>
}
