import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ThreadClient } from '../camp-client'
import type { AgentProfile } from './types'
import type { BuiltinComputerPort, BuiltinComputerStatus, ComputerSharedNode, ComputerSharingPort, HostWorkbench } from './host-services'
import { computerShareCopy, desktopComputerSharing, desktopRemoteComputer, hostFeatureError } from './host-services'
import type { ComputerShareScope } from './host-services'
import type { MemberDirectoryPort } from './ComputerAgentAccess'
import { ComputerShareScopeBadges, DeviceSharing } from './ComputerAgentAccess'
import { ComputerPanel } from './ComputerPanel'
import { BuiltinComputerPanel } from './BuiltinComputerPanel'
import { ComputerUnavailableHint } from './ComputerUnavailableHint'
import { ChoiceMenu, FormMessage, SurfaceDialog } from './Controls'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { Icon } from './icons'
import { uiAttribute, useInterfaceLanguage } from '../interface-language'
import './computer-workspace.css'

type Node = { nodeId: string; displayName: string; status: string; computerProtocolVersions: number[]; os: string | null }

/** One device another tenant shared with this one: the row names the owner and the
 *  scopes the grant actually carries, one badge per scope. Nothing here decides access —
 *  the Host intersects every request with its own record. */
export function SharedDeviceList({ nodes, english }: { nodes: readonly ComputerSharedNode[]; english: boolean }) {
  const copy = computerShareCopy(english)
  return <section className="ln-shared-devices" aria-label={copy.sharedWithMe}>
    <h3><Icon name="computer" size={15}/>{copy.sharedWithMe}</h3>
    {nodes.length === 0 ? <p className="ln-native-help">{copy.sharedEmpty}</p> : <ul>
      {nodes.map(node => <li key={node.nodeId} className="ln-device-share-row">
        <span><strong>{node.displayName}</strong><small>{node.ownerTenantId}</small></span>
        <ComputerShareScopeBadges scopes={node.scopes} english={english}/>
        <small>{node.status}</small>
      </li>)}
    </ul>}
  </section>
}

/** Optional Host ports this page reads when the adapter publishes them. Web's
 *  `ConsoleClient.workbench` supplies both; Desktop publishes neither, so every read below is
 *  guarded and an absent port means the question is never asked (the Owner behaviour). */
export type ComputerWorkbenchExtras = {
  capabilities?(): Promise<unknown>
  memberDirectory?: MemberDirectoryPort
}

/** The Host's own computer has exactly one honest answer per session. `absent` is an adapter
 *  that publishes no capability port at all (Desktop): the local screen stays as it was. Once
 *  a port exists, only an explicit `canAccessLocalComputer: true` opens it — loading, a failed
 *  read and a missing field all stay closed, because guessing here means sending a local
 *  request the Host is going to refuse. */
export type LocalComputerGate = 'absent' | 'loading' | 'granted' | 'denied'

export function localComputerGate(hasPort: boolean, reply: unknown): LocalComputerGate {
  if (!hasPort) return 'absent'
  if (!reply || typeof reply !== 'object') return 'denied'
  return (reply as { canAccessLocalComputer?: unknown }).canAccessLocalComputer === true ? 'granted' : 'denied'
}

/** One target decision for every render. A local screen this session may not use is never the
 *  selected target, so a Member lands on the first of their own online desktop devices and,
 *  with none, on nothing at all — never on a local request that can only 404. */
export function computerTarget(chosen: string, localAllowed: boolean, firstUsable: string): string {
  return chosen === 'local' && !localAllowed ? firstUsable : chosen
}

/** Private sentinel for the built-in sandbox in the target menu. It is never a paired node id
 *  (`builtin:desktop` itself could be reported by a remote node), so a remote row can never be
 *  mistaken for the isolated cloud desktop. */
export const CLOUD_ONLY_TARGET = 'builtin:desktop\u0000cloud-choice'

/** One target decision for the explicit cloud-only mode. While cloud is unavailable it resolves
 *  to nothing at all: never this computer and never another node. */
export function cloudOnlyTarget(cloudOnly: boolean, cloudAvailable: boolean, fallback: string): string {
  return cloudOnly ? (cloudAvailable ? CLOUD_ONLY_TARGET : '') : fallback
}

type ConnectionScope = { workbench?: HostWorkbench; sharing?: ComputerSharingPort }
type DirectoryState = { scope: ConnectionScope; nodes: Node[]; shared: ComputerSharedNode[]; loading: boolean; error: string; sharedError: string }
type BuiltinSnapshot = { scope: ConnectionScope; port: BuiltinComputerPort; status: BuiltinComputerStatus | null; failed: boolean }

function computerWorkbenchExtras(workbench: HostWorkbench | undefined): ComputerWorkbenchExtras {
  // `HostWorkbench` stays the contract; these two ports are the Web adapter's extra, so they
  // are read structurally and only when they are really callable.
  const port = workbench as (HostWorkbench & ComputerWorkbenchExtras) | undefined
  if (!port) return {}
  const { capabilities, memberDirectory } = port
  return {
    capabilities: typeof capabilities === 'function' ? capabilities.bind(port) : undefined,
    memberDirectory: typeof memberDirectory === 'function' ? memberDirectory.bind(port) : undefined
  }
}

/** Explicit target selection. Switching unmounts the previous view/lease first. */
export function ComputerWorkspace({workbench,client,agent,theme,onConnectDevice,allowNodeModeChange}:{allowNodeModeChange?:boolean;workbench?:HostWorkbench;client?:ThreadClient;agent:AgentProfile|null;theme:'day'|'night';onConnectDevice?():void}) {
  // Explicit cloud-only mode: only ever entered by the user's own choice below, and it
  // survives a connection switch as the user's choice instead of falling back to local.
  const [cloudScope,setCloudScope]=useState<ConnectionScope|null>(null)
  const cloudOnly = cloudScope !== null
  const [confirmation,setConfirmation]=useState<ConnectionScope|null>(null)
  // Every async answer is tagged with the connection that asked for it. A late list,
  // shared-device, availability or local-lease answer from a previous workbench can then
  // never paint itself on the new connection, even when node ids or port objects repeat.
  const [choiceState,setChoiceState]=useState<{scope:ConnectionScope; value:string}|null>(null)
  const [localState,setLocalState]=useState<{scope:ConnectionScope; ready:boolean|null}|null>(null)
  const [directory,setDirectory]=useState<DirectoryState|null>(null)
  const [builtinSnapshot,setBuiltinSnapshot]=useState<BuiltinSnapshot|null>(null)
  const [activeState,setActiveState]=useState<{scope:ConnectionScope; active:boolean}|null>(null)
  const loadTicket=useRef(0)
  const extra=useMemo(()=>computerWorkbenchExtras(workbench),[workbench,client])
  const [gate,setGate]=useState<{scope: typeof extra; value: LocalComputerGate}|null>(null)
  const localGate=gate?.scope===extra?gate.value:extra.capabilities?'loading':'absent'
  const english=useInterfaceLanguage()==='en'
  const copy=computerShareCopy(english)
  // The Web adapter carries the sharing port itself; Desktop keeps the same four fixed
  // operations behind Main, so preferring `workbench.sharing` and falling back to that
  // door is the whole wiring — no URL, no verb and no credential passes through here.
  // Memoised on `workbench`: the port must keep one identity, or every effect that
  // depends on it (the sharing list) would re-run on each render.
  const sharing=useMemo(()=>workbench?.sharing??desktopComputerSharing(),[workbench])
  // The connection is identified by the workbench object itself (the same identity the
  // sharing port was memoised on), not by a field-by-field comparison: two connections can
  // reuse every port and still must not receive each other's late answers.
  const connection=useMemo<ConnectionScope>(()=>({workbench,sharing}),[workbench,sharing,client,workbench?.builtinComputer])
  const connectionRef=useRef(connection)
  const connectionVersion=useRef(0)
  if(connectionRef.current!==connection){connectionRef.current=connection;connectionVersion.current+=1}
  const connectionKey=connectionVersion.current
  const chosen=choiceState?.scope===connection?choiceState.value:'' // empty follows the best available target until an explicit pick
  const setChosen=(value:string)=>setChoiceState({scope:connection,value})
  const localReady=localState?.scope===connection?localState.ready:null
  const currentDirectory=directory?.scope===connection?directory:null
  // A remote identity must never select a local or sandbox port by spelling its sentinel.
  const validId=(row:{nodeId:string})=>!!row.nodeId && row.nodeId!=='local' && !row.nodeId.includes('\0')
  const nodes=currentDirectory?.nodes.filter(validId)??[]
  const sharedNodes=currentDirectory?.shared.filter(validId)??[]
  const loading=currentDirectory?.loading??false
  const error=currentDirectory?.error??''
  const sharedError=currentDirectory?.sharedError??''
  const panelActive=activeState?.scope===connection&&activeState.active
  const reportLocalAvailability=useCallback((ready:boolean)=>setLocalState({scope:connection,ready}),[connection])
  const reportPanelActive=useCallback((active:boolean)=>setActiveState({scope:connection,active}),[connection])
  const load=useCallback(async()=>{
    const discover=workbench?.computerNodes
    if(!discover&&!sharing)return
    const ticket=++loadTicket.current
    const scope=connection
    const update=(patch:Partial<DirectoryState>)=>setDirectory(current=>{
      const base=current?.scope===scope?current:{scope,nodes:[],shared:[],loading:false,error:'',sharedError:''}
      return {...base,...patch}
    })
    update({loading:true,error:'',sharedError:''})
    try{
      if(discover){
        try{
          const value=await discover()
          if(ticket!==loadTicket.current)return
          update({nodes:value})
        }catch(cause){
          if(ticket!==loadTicket.current)return
          update({error:cause instanceof Error?cause.message:uiAttribute("无法读取执行设备。")})
        }
      }
      if(sharing){
        try{
          const value=await sharing.sharedNodes()
          if(ticket!==loadTicket.current)return
          update({shared:value})
        }catch(cause){
          if(ticket!==loadTicket.current)return
          update({shared:[],sharedError:hostFeatureError(cause)})
        }
      }
    }finally{
      if(ticket===loadTicket.current)update({loading:false})
    }
  },[workbench,sharing,connection])
  useEffect(()=>{void load();return ()=>{loadTicket.current++}},[load])
  // One authenticated answer decides the local screen. A failed read stays closed, and no
  // branch here ever falls back to the Host's own computer.
  useEffect(()=>{
    const read=extra.capabilities
    const setLocalGate=(value:LocalComputerGate)=>setGate({scope:extra,value})
    if(!read){setLocalGate('absent');return}
    let current=true
    setLocalGate('loading')
    read().then(reply=>{if(current)setLocalGate(localComputerGate(true,reply))},()=>{if(current)setLocalGate('denied')})
    return ()=>{current=false}
  },[extra])
  const usable=(row:{status:string;computerProtocolVersions:number[]}|undefined)=>!!row&&row.status==='online'&&row.computerProtocolVersions.includes(1)
  const localAllowed=localGate==='absent'||localGate==='granted'
  const firstUsable=nodes.find(node=>usable(node))?.nodeId??''
  const builtin=localGate==='granted'?workbench?.builtinComputer:undefined
  // A private sentinel keeps the built-in sandbox distinct from every paired node id:
  // a remote node reusing any similar string stays a remote node, never the built-in.
  const builtinId=CLOUD_ONLY_TARGET
  const currentSnapshot=builtin&&builtinSnapshot?.scope===connection&&builtinSnapshot.port===builtin?builtinSnapshot:null
  const builtinStatus=currentSnapshot?.status??null
  const cloudAvailable=!!builtin&&!currentSnapshot?.failed&&builtinStatus?.available===true
    && (builtinStatus.state==='running'||builtinStatus.state==='starting'||builtinStatus.state==='stopped')
  // With no usable cloud the cloud-only choice stays parked on an explicit notice:
  // it never falls back to this computer or another node by itself.
  const preferred=builtin && (!workbench?.computer || localReady===false)
    ? firstUsable || sharedNodes.find(node=>usable(node))?.nodeId || builtinId : 'local'
  const nodeId=cloudOnlyTarget(cloudOnly,cloudAvailable,computerTarget((chosen===builtinId&&!builtin?'':chosen) || preferred,localAllowed,firstUsable))
  const selected=nodeId===builtinId?undefined:nodes.find(node=>node.nodeId===nodeId)
  const sharedSelected=nodeId===builtinId?undefined:sharedNodes.find(node=>node.nodeId===nodeId)
  const cloudTarget=nodeId===builtinId&&!!builtin&&!selected&&!sharedSelected
  const resumeCloud=cloudOnly && cloudScope!==connection
  const cloudConfirm=confirmation===connection && cloudAvailable
  const allowed=(nodeId==='local'&&localAllowed)||usable(selected)||usable(sharedSelected)
  // Availability is a read-only status observation. Nothing here starts, grants or stops.
  // When the built-in panel is already showing, its own status read is the one we reuse;
  // otherwise the workspace asks once and seeds the panel with that answer.
  const builtinKnown=!!builtin&&!!currentSnapshot
  useEffect(()=>{
    if(!builtin||builtinKnown||(cloudTarget&&!resumeCloud))return
    let current=true
    builtin.status().then(value=>{if(current)setBuiltinSnapshot({scope:connection,port:builtin,status:value,failed:false})},()=>{if(current)setBuiltinSnapshot({scope:connection,port:builtin,status:null,failed:true})})
    return ()=>{current=false}
  },[builtin,connection,builtinKnown,cloudTarget,resumeCloud])
  const requestTarget=(value:string)=>{
    if(value===builtinId){
      if(!cloudAvailable||(cloudOnly&&nodeId===builtinId&&!resumeCloud))return
      setConfirmation(connection);return
    }
    if(cloudOnly)return
    setChosen(value)
  }
  const confirmCloudOnly=()=>{
    if(!cloudConfirm||connectionRef.current!==connection)return
    setCloudScope(connection);setChosen(builtinId);setConfirmation(null)
  }
  const leaveCloudOnly=()=>{setCloudScope(null);setConfirmation(null);setChosen('')}
  // A shared device is always driven through the node-scoped port: on Desktop the
  // environment's `remoteComputer` never names the node for the assistant family, so the
  // local adapter supplies the fully node-bound port; on Web it already does. Owner-only
  // nodes keep whatever the environment supplied, so nothing changes for them.
  const port=useMemo(()=>{
    if(nodeId==='local')return localAllowed?workbench?.computer:undefined
    if(nodeId===builtinId||!allowed)return undefined
    if(sharedSelected)return desktopRemoteComputer(nodeId)??workbench?.remoteComputer?.(nodeId)
    return workbench?.remoteComputer?.(nodeId)
  },[workbench,nodeId,allowed,localAllowed,sharedSelected])
  const scopeLabel=(scope:ComputerShareScope)=>scope==='computer.control'?copy.control:scope==='computer.agent_control'?copy.agent:copy.view
  return <section className="ln-computer-workspace" aria-label={uiAttribute("电脑与执行设备")}>
    {localGate==='loading'?<p className="ln-native-help">{uiAttribute("正在加载…")}</p>:<div className="ln-computer-target"><Icon name="computer" size={17}/><ChoiceMenu testId="computer-target" label={uiAttribute("选择要查看的电脑")} value={nodeId} disabled={cloudOnly} onChange={requestTarget} theme={theme} choices={[...(localAllowed?[{value:'local',label:uiAttribute("这台电脑"),description:uiAttribute("LOOM 所连接的电脑")}]:[]),...(cloudAvailable?[{value:builtinId,label:uiAttribute("仅使用隔离云桌面"),description:uiAttribute("只显示内置隔离云桌面，不切换到本机或其它设备")}]:[]),...(builtin&&!cloudAvailable&&!cloudOnly?[{value:builtinId,label:uiAttribute("内置云电脑（沙箱桌面）"),disabled:true}]:[]),...nodes.map(node=>({value:node.nodeId,label:node.displayName,description:node.status!=='online'?uiAttribute("设备离线"):node.computerProtocolVersions.includes(1)?uiAttribute("{0} · 支持电脑画面", node.os||uiAttribute("远端")):uiAttribute("可执行命令，暂无桌面"),disabled:node.status!=='online'||!node.computerProtocolVersions.includes(1)})),...sharedNodes.map(node=>({value:node.nodeId,label:node.displayName,description:[copy.sharedWithMe,...node.scopes.map(scopeLabel)].join(' · '),disabled:node.status!=='online'||!node.computerProtocolVersions.includes(1)}))]}/><button type="button" className="ln-icon-button" aria-label={uiAttribute("刷新电脑列表")} disabled={loading} onClick={()=>{if(!cloudTarget||resumeCloud)setBuiltinSnapshot(null);void load()}}><Icon name="refresh" size={15}/></button></div>}
    {error&&<FormMessage error>{error}</FormMessage>}
    {sharedError&&<FormMessage error>{sharedError}</FormMessage>}
    {nodeId!==''&&nodeId!=='local'&&nodeId!==builtinId&&<p className="ln-computer-target-hint">{uiAttribute("所选电脑：")}{selected?.displayName||sharedSelected?.displayName||uiAttribute("设备不可用")}</p>}
    {cloudOnly&&cloudAvailable&&<p className="ln-computer-target-hint">{uiAttribute("仅云桌面模式：只显示内置隔离云桌面，不会自动启动、授权或关闭云桌面。")}<button type="button" className="ln-text-action" onClick={leaveCloudOnly}>{uiAttribute("退出仅云桌面模式")}</button></p>}
    {cloudOnly&&!cloudAvailable&&<><FormMessage error>{uiAttribute("隔离云桌面当前不可用。不会回落到本机或其它设备；可退出此模式后重新选择。")}</FormMessage><div className="ln-computer-actions"><button type="button" className="ln-action" onClick={leaveCloudOnly}>{uiAttribute("退出仅云桌面模式")}</button></div></>}
    {cloudOnly && cloudAvailable && resumeCloud && <button type="button" className="ln-action" onClick={()=>requestTarget(builtinId)}>{uiAttribute("确认新连接的云桌面")}</button>}
    {localGate==='loading'||(cloudOnly&&(!cloudAvailable||resumeCloud))?null
      :nodeId===''?<p className="ln-native-help">{uiAttribute("选择要查看的电脑")}</p>
      :cloudTarget&&builtin?<BuiltinComputerPanel key={`builtin:${connectionKey}`} port={builtin}
        initialStatus={currentSnapshot?.status??undefined} agentPort={workbench?.computer?.agents}
        client={client} agent={agent} theme={theme}
        onStatusChange={(status,failed)=>setBuiltinSnapshot({scope:connection,port:builtin,status:failed?null:status,failed:!!failed})}/>
      :!allowed?<><FormMessage error>{uiAttribute("设备离线或桌面不可用，控制已停止。连接恢复后请重新授权。")}</FormMessage>
        <ComputerUnavailableHint status={null} viewActive={false} busy={loading} hasPort={!!port} retryDiscovery={workbench?.computerNodes?load:undefined} openSettings={onConnectDevice}/></>
      :<ComputerPanel key={JSON.stringify([connectionKey,nodeId,!!sharedSelected])} port={port} client={client} agent={agent} theme={theme}
        allowModeChange={nodeId !== 'local' && allowNodeModeChange} scopes={sharedSelected?.scopes}
        onAvailabilityChange={nodeId==='local'?reportLocalAvailability:undefined} onSessionActiveChange={reportPanelActive}
        retryDiscovery={(sharedSelected||!port)&&workbench?.computerNodes?load:undefined} openSettings={onConnectDevice}/>}
    <SurfaceDialog open={cloudConfirm} title={uiAttribute("仅使用隔离云桌面？")} theme={theme} onClose={()=>setConfirmation(null)} className="ln-room-dialog">
      <div className="ln-room-content">
        <p>{uiAttribute("选择后此工作区只显示内置隔离云桌面，不会自动切换到本机或其它设备，也不会自动启动云桌面或授予助手权限。")}</p>
        <p className="ln-settings-copy">{uiAttribute("仅影响这个页面的显示目标，不会授予后台操作权限。")}</p>
        {panelActive&&<p className="ln-settings-copy">{uiAttribute("当前有正在进行的电脑操作。切换会断开当前视图或控制，但不会撤销本机旧授权；需要时请到对应设备单独停止或撤销。")}</p>}
        {!panelActive&&<p className="ln-settings-copy">{uiAttribute("本机旧助手授权可能仍单独生效；需要时请到对应设备单独撤销。")}</p>}
        <div className="ln-form-actions">
          <button type="button" className="ln-action" onClick={()=>setConfirmation(null)}>{uiAttribute("取消")}</button>
          <button type="button" className="ln-action is-primary" onClick={confirmCloudOnly}>{uiAttribute("确认进入")}</button>
        </div>
      </div>
    </SurfaceDialog>
    {!sharedSelected&&selected&&sharing&&<DeviceSharing key={`sharing:${nodeId}:${connectionKey}`} sharing={sharing} nodeId={selected.nodeId} displayName={selected.displayName} directory={extra.memberDirectory}/>}
    {!cloudOnly&&sharing&&<SharedDeviceList nodes={sharedNodes} english={english}/>}
    {!cloudOnly&&!nodes.length&&!sharedNodes.length&&<Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name="computer" size={18}/></EmptyMedia><EmptyTitle>{uiAttribute("还没有可查看的其他电脑")}</EmptyTitle><EmptyDescription>{uiAttribute("在「设置 › 设备」中添加其他电脑后，这里会列出它们的执行位置；屏控必须单独授权。")}</EmptyDescription></EmptyHeader>{onConnectDevice&&<EmptyContent><button type="button" className="ln-action" onClick={onConnectDevice}>{uiAttribute("去连接设备")}</button></EmptyContent>}</Empty>}
  </section>
}
