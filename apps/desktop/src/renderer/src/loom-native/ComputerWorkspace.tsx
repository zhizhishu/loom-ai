import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ThreadClient } from '../camp-client'
import type { AgentProfile } from './types'
import type { ComputerSharedNode, HostWorkbench } from './host-services'
import { computerShareCopy, desktopComputerSharing, desktopRemoteComputer, hostFeatureError } from './host-services'
import type { ComputerShareScope } from './host-services'
import { ComputerShareScopeBadges, DeviceSharing } from './ComputerAgentAccess'
import { ComputerPanel } from './ComputerPanel'
import { ComputerUnavailableHint } from './ComputerUnavailableHint'
import { ChoiceMenu, FormMessage } from './Controls'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { Icon } from './icons'
import { uiAttribute, useInterfaceLanguage } from '../interface-language'

type Node = { nodeId: string; displayName: string; status: string; computerProtocolVersions: number[]; os: string | null }

/** One device another tenant shared with this one: the row names the owner and the
 *  scopes the grant actually carries, one badge per scope. Nothing here decides access —
 *  the Host intersects every request with its own record. */
export function SharedDeviceList({ nodes, english }: { nodes: readonly ComputerSharedNode[]; english: boolean }) {
  const copy = computerShareCopy(english)
  return <section className="ln-shared-devices" aria-label={copy.sharedWithMe}>
    <h3><Icon name="computer" size={15}/>{copy.sharedWithMe}</h3>
    {nodes.length === 0 ? <p className="ln-muted">{copy.sharedEmpty}</p> : <ul>
      {nodes.map(node => <li key={node.nodeId}>
        <span><strong>{node.displayName}</strong><small>{node.ownerTenantId}</small></span>
        <ComputerShareScopeBadges scopes={node.scopes} english={english}/>
        <small className="ln-share-state">{node.status}</small>
      </li>)}
    </ul>}
  </section>
}

/** Explicit target selection. Switching unmounts the previous view/lease first. */
export function ComputerWorkspace({workbench,client,agent,theme,onConnectDevice}:{workbench?:HostWorkbench;client?:ThreadClient;agent:AgentProfile|null;theme:'day'|'night';onConnectDevice?():void}) {
  const [nodeId,setNodeId]=useState('local')
  const [nodes,setNodes]=useState<Node[]>([])
  const [sharedNodes,setSharedNodes]=useState<ComputerSharedNode[]>([])
  const [loading,setLoading]=useState(false)
  const [error,setError]=useState('')
  const [sharedError,setSharedError]=useState('')
  const english=useInterfaceLanguage()==='en'
  const copy=computerShareCopy(english)
  // The Web adapter carries the sharing port itself; Desktop keeps the same four fixed
  // operations behind Main, so preferring `workbench.sharing` and falling back to that
  // door is the whole wiring — no URL, no verb and no credential passes through here.
  // Memoised on `workbench`: the port must keep one identity, or every effect that
  // depends on it (the sharing list) would re-run on each render.
  const sharing=useMemo(()=>workbench?.sharing??desktopComputerSharing(),[workbench])
  const load=useCallback(async()=>{
    const discover=workbench?.computerNodes
    if(!discover&&!sharing)return
    setLoading(true);setError('');setSharedError('')
    try{
      if(discover)setNodes(await discover())
    }catch(cause){setError(cause instanceof Error?cause.message:uiAttribute("无法读取执行设备。"))}
    finally{setLoading(false)}
    if(!sharing)return
    try{setSharedNodes(await sharing.sharedNodes())}
    catch(cause){setSharedNodes([]);setSharedError(hostFeatureError(cause))}
  },[workbench,sharing])
  useEffect(()=>{void load()},[load])
  const selected=nodes.find(node=>node.nodeId===nodeId)
  const sharedSelected=sharedNodes.find(node=>node.nodeId===nodeId)
  const usable=(row:{status:string;computerProtocolVersions:number[]}|undefined)=>!!row&&row.status==='online'&&row.computerProtocolVersions.includes(1)
  const allowed=nodeId==='local'||usable(selected)||usable(sharedSelected)
  // A shared device is always driven through the node-scoped port: on Desktop the
  // environment's `remoteComputer` never names the node for the assistant family, so the
  // local adapter supplies the fully node-bound port; on Web it already does. Owner-only
  // nodes keep whatever the environment supplied, so nothing changes for them.
  const port=useMemo(()=>{
    if(nodeId==='local')return workbench?.computer
    if(!allowed)return undefined
    if(sharedSelected)return desktopRemoteComputer(nodeId)??workbench?.remoteComputer?.(nodeId)
    return workbench?.remoteComputer?.(nodeId)
  },[workbench,nodeId,allowed,sharedSelected])
  const scopeLabel=(scope:ComputerShareScope)=>scope==='computer.control'?copy.control:scope==='computer.agent_control'?copy.agent:copy.view
  return <section className="ln-computer-workspace" aria-label={uiAttribute("电脑与执行设备")}>
    <div className="ln-computer-target"><Icon name="computer" size={17}/><ChoiceMenu testId="computer-target" label={uiAttribute("选择要查看的电脑")} value={nodeId} onChange={setNodeId} theme={theme} choices={[{value:'local',label:uiAttribute("这台电脑"),description:uiAttribute("LOOM 所连接的电脑")},...nodes.map(node=>({value:node.nodeId,label:node.displayName,description:node.status!=='online'?uiAttribute("设备离线"):node.computerProtocolVersions.includes(1)?uiAttribute("{0} · 支持电脑画面", node.os||uiAttribute("远端")):uiAttribute("可执行命令，暂无桌面"),disabled:node.status!=='online'||!node.computerProtocolVersions.includes(1)})),...sharedNodes.map(node=>({value:node.nodeId,label:node.displayName,description:[copy.sharedWithMe,...node.scopes.map(scopeLabel)].join(' · '),disabled:node.status!=='online'||!node.computerProtocolVersions.includes(1)}))]}/><button type="button" className="ln-icon-button" aria-label={uiAttribute("刷新电脑列表")} disabled={loading} onClick={()=>{void load()}}><Icon name="refresh" size={15}/></button></div>
    {error&&<FormMessage error>{error}</FormMessage>}
    {sharedError&&<FormMessage error>{sharedError}</FormMessage>}
    {nodeId!=='local'&&<p className="ln-computer-target-hint">{uiAttribute("所选电脑：")}{selected?.displayName||sharedSelected?.displayName||uiAttribute("设备不可用")}</p>}
    {nodeId!=='local'&&!allowed?<><FormMessage error>{uiAttribute("设备离线或桌面不可用，控制已停止。连接恢复后请重新授权。")}</FormMessage><ComputerUnavailableHint status={null} viewActive={false} busy={loading} hasPort={!!port} retryDiscovery={workbench?.computerNodes?load:undefined} openSettings={onConnectDevice}/></>:sharedSelected?<ComputerPanel key={nodeId} port={port} client={client} agent={agent} theme={theme} scopes={sharedSelected.scopes} retryDiscovery={workbench?.computerNodes?load:undefined} openSettings={onConnectDevice}/>:<ComputerPanel key={nodeId} port={port} client={client} agent={agent} theme={theme} retryDiscovery={!port&&workbench?.computerNodes?load:undefined} openSettings={onConnectDevice}/>}
    {!sharedSelected&&selected&&sharing&&<DeviceSharing key={`sharing:${nodeId}`} sharing={sharing} nodeId={selected.nodeId} displayName={selected.displayName}/>}
    {sharing&&<SharedDeviceList nodes={sharedNodes} english={english}/>}
    {!nodes.length&&!sharedNodes.length&&<Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name="computer" size={18}/></EmptyMedia><EmptyTitle>{uiAttribute("还没有可查看的其他电脑")}</EmptyTitle><EmptyDescription>{uiAttribute("在「设置 › 设备」中添加其他电脑后，这里会列出它们的执行位置；屏控必须单独授权。")}</EmptyDescription></EmptyHeader>{onConnectDevice&&<EmptyContent><button type="button" className="ln-action" onClick={onConnectDevice}>{uiAttribute("去连接设备")}</button></EmptyContent>}</Empty>}
  </section>
}
