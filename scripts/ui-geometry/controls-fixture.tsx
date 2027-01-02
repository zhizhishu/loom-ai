import { useState } from 'react'
import { ThreadClientProvider } from '@/camp-client'
import { ConversationView } from '@/loom-native/ConversationView'
import { Inspector } from '@/loom-native/Inspector'
import { RfbViewport } from '@/loom-native/RfbViewport'
import type { ComposerModelCatalog } from '@/loom-native/ComposerModelPicker'
import type { BuiltinComputerPort, ComputerAgentMode, ComputerAgentPort } from '@/loom-native/host-services'
import type { AgentProfile, ThreadSnapshot } from '@/loom-native/types'
import { client } from './fixture'

// Supply real components with isolated, synthetic receipts. No live account, host or socket.
const sample = 'deepseek-v4.1-flash'
const agent = { agentId:'solo', displayName:'测试助手', presence:'present', teamRole:'助手',
  runtimeConfiguration:{adapterKind:'pi', model:{mode:'runtime_default'}},
  runtimeReadiness:{status:'ready', blockers:[]}, version:1 } as unknown as AgentProfile
const duo = { agentId:'duo', displayName:'二号助手', presence:'present', teamRole:'助手',
  runtimeConfiguration:{adapterKind:'pi', model:{mode:'runtime_default'}},
  runtimeReadiness:{status:'ready', blockers:[]}, version:1 } as unknown as AgentProfile
const agents = [agent, duo]
const makeSnapshot = (id: string, target: AgentProfile, title: string) => ({
  thread:{ id, title, defaultLeadAgentId:target.agentId, version:1 },
  members:[{...target, membershipStatus:'active', profilePresence:'present'}], messages:[], approvals:[],
  turns:[], agentRuns:[], tasks:[], executionEvidence:[], membershipReconciliations:[],
  memberCreations:[], agentRunImages:[], agentRunFileChanges:[], messageDeliveries:[], throughGlobalSequence:1
} as unknown as ThreadSnapshot)
const threadCases = [
  { item:{id:'one',threadId:'one',agentId:'solo',missionId:null,title:'单聊测试',subtitle:'',unread:false,updatedAt:null}, snapshot:makeSnapshot('one',agent,'单聊测试') },
  { item:{id:'two',threadId:'two',agentId:'duo',missionId:null,title:'二号单聊',subtitle:'',unread:false,updatedAt:null}, snapshot:makeSnapshot('two',duo,'二号单聊') },
  { item:{id:'one-b',threadId:'one-b',agentId:'solo',missionId:null,title:'单聊二窗',subtitle:'',unread:false,updatedAt:null}, snapshot:makeSnapshot('one-b',agent,'单聊二窗') },
  { item:{id:'two',threadId:'two',agentId:'duo',missionId:null,title:'二号单聊',subtitle:'',unread:false,updatedAt:null}, snapshot:makeSnapshot('two',duo,'二号单聊') },
  { item:{id:'one',threadId:'one',agentId:'solo',missionId:null,title:'单聊测试',subtitle:'',unread:false,updatedAt:null}, snapshot:makeSnapshot('one',agent,'单聊测试') },
  { item:{id:'one-b',threadId:'one-b',agentId:'solo',missionId:null,title:'单聊二窗',subtitle:'',unread:false,updatedAt:null}, snapshot:makeSnapshot('one-b',agent,'单聊二窗') }
]
const catalog: ComposerModelCatalog = { status: 'ready', models: [
  { id: 'pi://runtime-default', displayName: 'Pi native default', isDefault: true, hidden: false, deprecated: false, options: [] },
  { id: 'pi://model?provider=loom&id=' + sample, displayName: sample, isDefault: false, hidden: false, deprecated: false, options: [] }
] }
const stats = { connects:0, writes:0, reads:[] as string[], written:[] as string[], clicks:[] as number[][] }
const modes: Record<string, ComputerAgentMode> = { solo: 'ask', duo: 'ask' }
const permissions = {
  modeStatus: async (assistantId:string) => { stats.reads.push(assistantId); return {assistantId, mode: modes[assistantId] ?? 'ask'} },
  setMode: async (assistantId:string, next:ComputerAgentMode) => { stats.writes++; stats.written.push(assistantId); modes[assistantId]=next; return {assistantId,mode:next} }
} as unknown as ComputerAgentPort
const port = {
  async connect(signal: AbortSignal) {
    stats.connects++
    const socket = { readyState:WebSocket.OPEN, close() {}, onmessage:null as ((packet:{data:ArrayBuffer})=>void)|null,
      send(buffer:ArrayBuffer) {
        const b = new Uint8Array(buffer)
        if (b[0]===5 && b[1]===1) stats.clicks.push([b[2]*256+b[3],b[4]*256+b[5]])
      } }
    // 960 x 600 in-memory RFB frame with an unambiguous centre target.
    setTimeout(()=>{
      if (signal.aborted) return
      const source=document.createElement('canvas'); source.width=960; source.height=600
      const ctx=source.getContext('2d')!
      ctx.fillStyle='#e8edf5'; ctx.fillRect(0,0,960,600)
      ctx.fillStyle='#1f304b'; ctx.font='24px sans-serif'; ctx.fillText('LOOM · 云电脑操作测试',32,52)
      ctx.fillStyle='#275de0'; ctx.fillRect(420,270,120,60)
      ctx.fillStyle='white'; ctx.textAlign='center'; ctx.fillText('中心',480,308)
      const header=[...new TextEncoder().encode('RFB 003.008\n'),1,1,0,0,0,0,3,192,2,88,...Array<number>(20).fill(0),
        0,0,0,1, 0,0,0,0, 3,192,2,88, 0,0,0,0]
      const pixels=ctx.getImageData(0,0,960,600).data
      const data=new Uint8Array(header.length+pixels.length);data.set(header);data.set(pixels,header.length)
      socket.onmessage?.({data:data.buffer})
    },0)
    return socket as unknown as WebSocket
  }
} satisfies Pick<BuiltinComputerPort, 'connect'>
const noop = () => {}
export function ControlsFixture() {
  const [desktop, setDesktop] = useState(false)
  const [threadIndex, setThreadIndex] = useState(0)
  const active = threadCases[threadIndex] ?? threadCases[0]
  const currentAgent = agents.find(candidate => candidate.agentId === active.item.agentId) ?? agent
  Object.assign(window, {
    controlStats:stats,
    showDesktop:()=>setDesktop(true),
    switchThread:(index:number)=>setThreadIndex(index % threadCases.length)
  })
  const overlay = !desktop && window.innerWidth <= 800
  return <ThreadClientProvider client={client}><div className="ln-app" data-theme="day"><section className="ln-frame" data-inspector-overlay={overlay || undefined}>
    {desktop ? <aside className="ln-inspector" style={{width:410,maxWidth:'100%',flex:'0 1 410px'}}>
      <div className="ln-inspector-scroll"><div className="ln-computer-panel">
        <RfbViewport port={port as BuiltinComputerPort} canControl onDisconnect={noop}/>
      </div></div></aside> : <>
      <ConversationView item={active.item} snapshot={active.snapshot} client={client} agents={agents} bundles={[]}
        loading={false} sending={false} draft="" files={[]} error={null} onDraft={noop} onFiles={noop} onSend={noop}
        onProfile={noop} onArtifact={noop} onShowSidebar={noop} sidebarHidden={false} onShowWork={noop} inspectorHidden={false}
        onAttachment={noop} onResolveApproval={noop} approvalBusy={false}/>
      <Inspector mode="profile" tab="details" client={client} agents={agents} agent={currentAgent} activeMembers={[currentAgent]}
        bundles={[]} threadId={active.item.threadId} conversationTitle={active.item.title} loading={false} expanded={false}
        runtimeCatalog={catalog} computerAgents={permissions}
        onRuntimeSaved={async()=>{ throw Error('unexpected runtime save') }} onModelCatalogRetry={noop}
        onTab={noop} onMode={noop} onClose={noop} onExpand={noop} onArtifact={noop} onOpenConversation={noop}/>
    </>}
  </section></div></ThreadClientProvider>
}
