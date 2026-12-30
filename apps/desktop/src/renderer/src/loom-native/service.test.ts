import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionApprovalView, AgentProfile, AgentRunView, LoomControlSnapshot, LoomStageReview, MessageQuoteSnapshot, MissionRecord, NavigationSnapshot, StoredCommandResult, ThreadComposerDraftView, ThreadOpenProjection, ThreadSnapshot } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { emptyLocalThreadComposerDraft, loadLocalThreadComposerDraft, saveLocalThreadComposerDraft } from '../camp-composer-local-store'
import { bootstrapSelection, conversationItems, createThreadForAgent, latestStageReview, LOOM_BUNDLE_CONCURRENCY, LoomCommandRejected, prepareSendDraft, readThreadSnapshot, readWorkBundle, readWorkBundles, readWorkBundlesFast, sendThreadMessage, stageDraftAttachments, stageReviewFacts, steerTargetsFor, threadMessageSendParams, workControl } from './service'
import type { RoomPort } from './room-service'
import { resolveRoomPermission } from './room-service'
import { resolveApprovalAndRefresh } from './LoomApp'
import type { WorkBundle } from './types'
import { ConsoleClient, type WebOperation } from '../../../../../web/src/client'
import { notifyUnconfirmedThreadSend } from '../camp-client'
import { enqueueOutbox, readOutbox } from './pending-outbox-store'

it.each(['text', 'attachment', 'storage failure'])('observes an in-flight Web %s send without taking over pending-command recovery', async mode => {
  const threadId = 'web-in-flight'
  if (mode === 'attachment') saveLocalThreadComposerDraft({
    ...emptyLocalThreadComposerDraft(threadId), body: 'later', attachments: [{
      id: '11111111-1111-4111-8111-111111111111', sourcePath: '/controlled/file', displayName: 'file.txt',
      kind: 'file', fileCount: null, mediaType: 'text/plain', byteSize: 4, previewKind: 'none', availability: 'available'
    }]
  })
  let rejectSend: ((error: Error) => void) | undefined
  let recorded = false
  let reconciles = 0
  const dispatches: Array<Record<string, unknown>> = []
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
    if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
    const request = JSON.parse(String(options?.body))
    if (request.operation === 'commands.reconcile') {
      reconciles++
      return Response.json({ result: recorded ? { state: 'recorded', result: { commandResult: applied } } : { state: 'unknown' } })
    }
    expect(request.operation).toBe('thread.messages.send')
    dispatches.push(request.params)
    return new Promise<Response>((_, reject) => { rejectSend = reject })
  })
  const transport = new ConsoleClient('http://localhost:4317', fetcher)
  await transport.login('b'.repeat(64))
  const client = mockClient(vi.fn((method, params) => transport.request(method as WebOperation, params)))
  const enqueue = mode === 'storage failure' ? vi.fn(() => { throw new Error('quota') }) : undefined
  let settled = false
  const sending = sendThreadMessage(client, { threadId, text: 'later', files: [] }, enqueue).then(result => { settled = true; return result })
  await vi.waitFor(() => expect(rejectSend).toBeTypeOf('function'))
  expect(readOutbox(threadId)).toEqual([])
  rejectSend!(new TypeError('response lost'))
  await vi.waitFor(() => expect(reconciles).toBeGreaterThan(0))
  expect(transport.pendingCommandCount).toBe(1)
  expect(settled).toBe(false)
  if (mode === 'text') {
    expect(readOutbox(threadId)).toMatchObject([{ commandId: dispatches[0]!.commandId, params: dispatches[0], state: 'unconfirmed', text: 'later' }])
    notifyUnconfirmedThreadSend(dispatches[0])
    expect(readOutbox(threadId)).toHaveLength(1)
  } else expect(readOutbox(threadId)).toEqual([])
  if (enqueue) expect(enqueue).toHaveBeenCalledOnce()
  recorded = true
  await vi.waitFor(async () => { await transport.reconcilePending(); expect(transport.pendingCommandCount).toBe(0) })
  await expect(sending).resolves.toEqual({ threadMessageId: 'msg1' })
  if (mode === 'text') expect(readOutbox(threadId)).toMatchObject([{ state: 'accepted' }])
  expect(dispatches).toHaveLength(1)
  transport.clear()
})

it.each(['accepted', 'rejected'])('does not enqueue a Web send with an explicit %s result or retain its observer', async outcome => {
  const threadId = 'web-explicit'
  let params: Record<string, unknown> | undefined
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
    if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 6, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
    const request = JSON.parse(String(options?.body))
    if (request.operation === 'commands.reconcile') return Response.json({ result: { state: 'unknown' } })
    params = request.params
    return Response.json(outcome === 'accepted' ? { result: { commandResult: applied } } : { error: { code: 'INVALID_ARGUMENT', message: 'invalid' } })
  })
  const transport = new ConsoleClient('http://localhost:4317', fetcher)
  await transport.login('b'.repeat(64))
  const client = mockClient(vi.fn((method, input) => transport.request(method as WebOperation, input)))
  const sending = sendThreadMessage(client, { threadId, text: 'later', files: [] })
  if (outcome === 'accepted') await expect(sending).resolves.toEqual({ threadMessageId: 'msg1' })
  else await expect(sending).rejects.toThrow('invalid')
  notifyUnconfirmedThreadSend(params)
  expect(readOutbox(threadId)).toEqual([])
  expect(transport.pendingCommandCount).toBe(0)
  transport.clear()
})

it('rejects a Host that still answers the retired v5 login handshake', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async url => {
    if (String(url).endsWith('/login')) return Response.json({ protocolVersion: 5, token: 'a'.repeat(64), clientId: 'd'.repeat(64), editorProof: 'e'.repeat(64), ownerId: 'local_user' })
    return Response.json({})
  })
  const transport = new ConsoleClient('http://localhost:4317', fetcher)
  await expect(transport.login('b'.repeat(64))).rejects.toThrow('网页端与服务的版本不一致')
  expect(transport.authenticated).toBe(false)
})

it('queues a known offline failure as unsent and freezes its command identity',async()=>{
  const offline=Object.assign(new Error('offline'),{code:'transport.unavailable'})
  const request=vi.fn().mockRejectedValue(offline);const enqueue=vi.fn()
  await expect(sendThreadMessage(mockClient(request),{threadId:'offline-known',text:'later',files:[]},enqueue)).rejects.toBe(offline)
  expect(enqueue).toHaveBeenCalledTimes(1)
  expect(enqueue.mock.calls[0]?.[0]).toMatchObject({state:'pending',commandId:request.mock.calls[0]?.[1].commandId,params:request.mock.calls[0]?.[1]})
})
it('never persists existing draft attachments even when the current File list is empty',async()=>{
  const threadId='outbox-saved-attachment'
  const draft={...emptyLocalThreadComposerDraft(threadId),body:'file',attachments:[{id:'11111111-1111-4111-8111-111111111111',sourcePath:'/controlled/file',displayName:'file.txt',kind:'file',fileCount:null,mediaType:'text/plain',byteSize:4,previewKind:'none',availability:'available'}]}
  saveLocalThreadComposerDraft(draft as ReturnType<typeof emptyLocalThreadComposerDraft>)
  const enqueue=vi.fn();const request=vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
  await expect(sendThreadMessage(mockClient(request),{threadId,text:'file',files:[]},enqueue)).rejects.toThrow('附件不能')
  expect(enqueue).not.toHaveBeenCalled()
})
it('does not confuse an explicit request error with transport uncertainty',async()=>{
  const error=Object.assign(new Error('invalid'),{code:'INVALID_ARGUMENT'})
  const enqueue=vi.fn();const request=vi.fn().mockRejectedValue(error)
  await expect(sendThreadMessage(mockClient(request),{threadId:'outbox-invalid',text:'invalid',files:[]},enqueue)).rejects.toBe(error)
  expect(enqueue).not.toHaveBeenCalled()
})
let store: Map<string,string>
beforeEach(() => {
  store=new Map()
  vi.stubGlobal('window',{localStorage:{getItem:(key:string)=>store.get(key)??null,setItem:(key:string,value:string)=>store.set(key,value),removeItem:(key:string)=>store.delete(key)}})
})
afterEach(()=>vi.unstubAllGlobals())
const mission={missionId:'m',threadId:'mission-thread',title:'Existing group',description:'Actual mission',defaultLeadAgentId:'agent',hasUnread:false,runningAgentIds:[],updatedAt:'2026-11-13T00:00:00Z'} as unknown as MissionRecord
const navigation={schemaVersion:3,throughGlobalSequence:4,quickChat:{totalCount:0,recentThreads:[]},projects:[]} satisfies NavigationSnapshot
const agent={agentId:'agent',displayName:'Helper',presence:'present',removedAt:null,memberOrder:0,teamRole:'Build'} as AgentProfile
const applied={commandId:'x',commandType:'thread.messages.send',status:'applied',code:'ok',payload:{threadMessageId:'msg1'},resultEntity:null,recordedAt:'2026-11-13T00:00:00Z'}
function mockClient(request: ReturnType<typeof vi.fn>) {const recovery=new Map<string,unknown>();return {request,editingRecovery:{get:(k:string)=>recovery.get(k),set:(k:string,v:unknown)=>recovery.set(k,v)}} as unknown as ThreadClient}

describe('native data boundary and read-only startup',()=>{
  it('includes real mission threads even when ordinary navigation excludes them',()=>{
    const items=conversationItems([agent],navigation,[mission]);expect(items.find(x=>x.threadId==='mission-thread')).toMatchObject({title:'Existing group',missionId:'m'})
    expect(items.find(x=>x.id==='agent:agent')).toBeDefined();expect(bootstrapSelection(items,[mission])?.threadId).toBe('mission-thread')
  })
  it('orphan member selection is represented without a fabricated conversation',()=>{
    const items=conversationItems([agent],navigation,[]);expect(items).toHaveLength(1);expect(items[0].threadId).toBeNull()
  })
  it('uses the actual Web-approved open method instead of a desktop-only snapshot method',async()=>{
    const projection={schemaVersion:9,throughGlobalSequence:4,thread:{id:'t'},members:[],membershipReconciliations:[],tasksEnabled:false,messages:[],messageDeliveries:[],turns:[],agentRuns:[],executionEvidence:[],agentRunFileChanges:[],approvals:[]} as unknown as ThreadOpenProjection
    const request=vi.fn().mockResolvedValue(projection)
    expect((await readThreadSnapshot(mockClient(request),'t')).thread.id).toBe('t')
    expect(request).toHaveBeenCalledWith('threads.open',expect.objectContaining({threadId:'t'}))
  })
  it('carries member timeline events into the opened conversation snapshot',async()=>{
    const projection={schemaVersion:9,throughGlobalSequence:4,thread:{id:'t'},members:[],membershipReconciliations:[],tasksEnabled:false,messages:[],messageDeliveries:[],turns:[],agentRuns:[],executionEvidence:[],agentRunFileChanges:[],approvals:[]} as unknown as ThreadOpenProjection
    const event={globalSequence:3,eventId:'evt-add',eventType:'thread.member_added',threadId:'t',entityType:'agent_profile',entityId:'agent',actorType:'user',actorId:'local_user',sourceAgentRunId:null,executionEpoch:null,payload:{agentId:'agent'},createdAt:'2026-11-26T00:00:00Z'}
    const request=vi.fn(async(method:string)=>method==='camps.memberTimeline'?[event]:projection)
    expect((await readThreadSnapshot(mockClient(request),'t')).timeline).toEqual([event])
    expect(request).toHaveBeenCalledWith('camps.memberTimeline',{threadId:'t'})
  })
  it('rejects a snapshot for a different conversation',async()=>{
    const request=vi.fn().mockResolvedValue({schemaVersion:9,thread:{id:'other'}})
    await expect(readThreadSnapshot(mockClient(request),'t')).rejects.toThrow()
  })
  it('creates only a pending, one-member quick-chat when explicitly requested',async()=>{
    const request=vi.fn().mockResolvedValue({...applied,payload:{threadId:'new'}})
    await createThreadForAgent(mockClient(request),'agent')
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('threads.create',expect.objectContaining({workspace:null,memberAgentIds:['agent'],defaultLeadAgentId:'agent',activationState:'pending'}))
  })
})

describe('native work bundle review facts',()=>{
  const stageReview={stageReviewId:'sr1',taskId:'task-1',candidateId:'cand-1',reviewerAgentId:'agent',
    reviewerAgentRunId:'run-1',policyRevision:2,manifestHash:'sha256:abc',verdict:'request_changes',
    reason:'criteria 2 missing',criteriaResults:[],reviewedAt:'2026-11-13T00:00:00Z'} as LoomStageReview
  const snapshot=(over:Partial<LoomControlSnapshot>={})=>({missionId:'m',policy:null,
    stageReviews:[stageReview],dispatches:[],evaluatedAt:'2026-11-13T00:00:00Z',...over}) as LoomControlSnapshot
  const candidate={candidateId:'cand-1',taskId:'task-1',agentRunId:'run-1',contentHash:'sha256:x',
    evidenceIds:[],acceptanceCriteria:{version:'v1',criteria:[]},previousCandidateId:null,
    verificationStatus:'unverified',acceptanceStatus:'pending',createdAt:'2026-11-13T00:00:00Z'}
  /** 一个按方法路由的 Fake Host：默认给空集合，控制投影按 `control` 决定。 */
  function host(options:{control?:unknown;controlError?:unknown;reviews?:unknown;many?:unknown}={}) {
    const request=vi.fn(async(method:string):Promise<unknown>=>{
      if(method==='loom.control.get'){
        if(options.controlError!==undefined) throw options.controlError
        return options.control??snapshot()
      }
      if(method==='loom.bundles.getMany') return options.many??{bundles:[]}
      if(method==='loom.plan.get') return null
      if(method==='loom.tasks.list') return [{taskId:'task-1',title:'T'}]
      if(method==='loom.candidates.list') return [candidate]
      if(method==='loom.reviews.list') return 'reviews' in options ? options.reviews : []
      if(method==='loom.artifacts.list') return {artifacts:[]}
      return []
    })
    return mockClient(request)
  }
  it('reads the actual control projection and its stage reviews',async()=>{
    const bundle=await readWorkBundle(host(),mission)
    expect(bundle.control?.status).toBe('observed')
    const facts=stageReviewFacts(bundle)
    expect(facts.status).toBe('observed')
    if(facts.status!=='observed') throw Error('unreachable')
    expect(facts.stageReviews).toHaveLength(1)
    expect(latestStageReview(facts.stageReviews,'cand-1')?.verdict).toBe('request_changes')
    expect(latestStageReview(facts.stageReviews,'cand-2')).toBeNull()
  })
  it('keeps a control projection for another Mission unknown instead of adopting it',async()=>{
    const bundle=await readWorkBundle(host({control:snapshot({missionId:'other'})}),mission)
    const control=workControl(bundle)
    expect(control).toMatchObject({status:'unknown',reason:'invalid'})
    if(control.status!=='unknown') throw Error('unreachable')
    expect(control.message).toContain('另一项工作')
    // 未知不回推结论：阶段审查不是空列表，也不会被读成「在等你」。
    expect(stageReviewFacts(bundle).status).toBe('unknown')
  })
  it('treats a snapshot without the stage-review receipt as unknown, not as no review',async()=>{
    const incomplete=snapshot() as unknown as Record<string,unknown>
    delete incomplete.stageReviews
    const bundle=await readWorkBundle(host({control:incomplete}),mission)
    const control=workControl(bundle)
    expect(control).toMatchObject({status:'unknown',reason:'invalid'})
    if(control.status!=='unknown') throw Error('unreachable')
    expect(control.message).toContain('stageReviews')
    expect(stageReviewFacts(bundle)).toMatchObject({status:'unknown',reason:'invalid'})
  })
  it('keeps the bundle with unknown facts when the control read itself fails',async()=>{
    const bundle=await readWorkBundle(host({controlError:new Error('offline')}),mission)
    const control=workControl(bundle)
    expect(control).toMatchObject({status:'unknown',reason:'read_failed'})
    if(control.status!=='unknown') throw Error('unreachable')
    expect(control.message).toBe('offline')
    expect(stageReviewFacts(bundle).status).toBe('unknown')
  })
  it('fails a missing review receipt instead of inventing a pending review',async()=>{
    await expect(readWorkBundle(host({reviews:null}),mission)).rejects.toThrow()
    const all=await readWorkBundles(host({reviews:null}),[mission])
    expect(all.bundles).toHaveLength(0)
    expect(all.errors).toHaveLength(1)
  })
  it('treats a bundle without a control read as not read, never as approved',()=>{
    const bare={mission,plan:null,tasks:[],candidates:[],artifacts:[],reviews:[],verifications:[]} as WorkBundle
    expect(workControl(bare)).toMatchObject({status:'unknown',reason:'not_read'})
    expect(stageReviewFacts(bare)).toMatchObject({status:'unknown',reason:'not_read'})
  })
  const row=(over:Record<string,unknown>={})=>({missionId:'m',plan:null,tasks:[{taskId:'task-1',title:'T'}],candidates:[candidate],
    reviews:[],verifications:[],artifacts:{artifacts:[]},...over})
  it('fills an absent batch control projection with the same facts the ordinary read returns',async()=>{
    const batched=await readWorkBundlesFast(host({many:{bundles:[row()]}}),[mission])
    const ordinary=await readWorkBundle(host(),mission)
    expect(batched.errors).toHaveLength(0)
    expect(batched.bundles).toHaveLength(1)
    expect(workControl(batched.bundles[0])).toEqual(workControl(ordinary))
    expect(stageReviewFacts(batched.bundles[0])).toEqual(stageReviewFacts(ordinary))
    expect(stageReviewFacts(batched.bundles[0])).toMatchObject({status:'observed'})
    const facts=stageReviewFacts(batched.bundles[0])
    if(facts.status!=='observed') throw Error('unreachable')
    expect(latestStageReview(facts.stageReviews,'cand-1')).toEqual(stageReview)
  })
  it('applies the same control classification to a batch row that carries it',async()=>{
    const many={bundles:[row({control:snapshot()})]}
    const batched=await readWorkBundlesFast(host({many}),[mission])
    expect(workControl(batched.bundles[0])).toEqual(workControl(await readWorkBundle(host(),mission)))
    const wrong={bundles:[row({control:snapshot({missionId:'other'})})]}
    const other=await readWorkBundlesFast(host({many:wrong}),[mission])
    expect(workControl(other.bundles[0])).toMatchObject({status:'unknown',reason:'invalid'})
    // 批次行自带错 Mission 投影时也不会再被逐 Mission 覆写成“读到了”。
    expect(other.bundles[0].control).toMatchObject({status:'unknown',reason:'invalid'})
  })
  it('reads batch control facts with bounded concurrency instead of an unbounded storm',async()=>{
    const missions=Array.from({length:9},(_,index)=>({...mission,
      missionId:`m${index}`,threadId:`t${index}`,title:`M${index}`}) as MissionRecord)
    let inFlight=0,peak=0
    const request=vi.fn(async(method:string,params?:{missionId?:string;missionIds?:string[]}):Promise<unknown>=>{
      // 严格按请求的 missionIds 回行：多回或漏回都会让批量投影形状校验失败、退化为六源回退，
      // 那样这条用例就测不到“批量行缺 control 时按 Mission 补读”的路径。
      if(method==='loom.bundles.getMany') return {bundles:(params?.missionIds??[]).map(id=>row({missionId:id}))}
      if(method==='loom.control.get'){
        inFlight+=1;peak=Math.max(peak,inFlight)
        await new Promise(resolve=>setTimeout(resolve,0))
        inFlight-=1
        return snapshot({missionId:String(params?.missionId??'m')})
      }
      // 批次成功时不该再发六源单读：发出来就说明走的是回退路径，不是被测路径。
      throw Error(`batch control read must not issue ${method}`)
    })
    const batched=await readWorkBundlesFast(mockClient(request),missions)
    const calls=(name:string)=>request.mock.calls.filter(([method])=>method===name)
    expect(batched.errors).toHaveLength(0)
    expect(batched.bundles).toHaveLength(9)
    // 9 个 Mission 被 8+1 分两批：既有批量请求，也有逐 Mission 的 control 补读，没有六源单读。
    expect(calls('loom.bundles.getMany').map(([,params])=>params?.missionIds)).toEqual([
      missions.slice(0,8).map(item=>item.missionId),[missions[8].missionId]])
    expect(calls('loom.control.get')).toHaveLength(9)
    expect(peak).toBe(LOOM_BUNDLE_CONCURRENCY)
    for(const bundle of batched.bundles) expect(workControl(bundle).status).toBe('observed')
  })
  it('keeps the bundle unknown when the batch and the control read both fail',async()=>{
    const client=host({many:Promise.reject(new Error('batch unavailable')),controlError:new Error('offline')})
    const recovered=await readWorkBundlesFast(client,[mission])
    expect(recovered.errors).toHaveLength(0)
    expect(recovered.bundles).toHaveLength(1)
    expect(recovered.bundles[0].tasks).toHaveLength(1)
    expect(workControl(recovered.bundles[0])).toMatchObject({status:'unknown',reason:'read_failed'})
    expect(stageReviewFacts(recovered.bundles[0]).status).toBe('unknown')
  })
  it('keeps the six sources when a control receipt is malformed instead of dropping the bundle',async()=>{
    const malformed=snapshot() as unknown as Record<string,unknown>
    delete malformed.policy
    const ordinary=await readWorkBundle(host({control:malformed}),mission)
    expect(ordinary.tasks).toHaveLength(1)
    expect(ordinary.candidates).toHaveLength(1)
    expect(workControl(ordinary)).toMatchObject({status:'unknown',reason:'invalid'})
    const batched=await readWorkBundlesFast(host({many:{bundles:[row({control:malformed})]}}),[mission])
    expect(batched.bundles).toHaveLength(1)
    expect(batched.bundles[0].tasks).toHaveLength(1)
    expect(workControl(batched.bundles[0])).toMatchObject({status:'unknown',reason:'invalid'})
  })
  it('selects the newest stage review across an unordered ledger and keeps ledger order on ties',()=>{
    const older={...stageReview,stageReviewId:'older',reviewedAt:'2026-11-12T00:00:00Z'}
    const newest={...stageReview,stageReviewId:'newest',reviewedAt:'2026-11-14T00:00:00Z'}
    const middle={...stageReview,stageReviewId:'middle',reviewedAt:'2026-11-13T00:00:00Z'}
    expect(latestStageReview([older,newest,middle],'cand-1')?.stageReviewId).toBe('newest')
    expect(latestStageReview([newest,older,middle],'cand-1')?.stageReviewId).toBe('newest')
    const first={...stageReview,stageReviewId:'first'}
    const last={...stageReview,stageReviewId:'last'}
    expect(latestStageReview([first,last],'cand-1')?.stageReviewId).toBe('last')
    expect(latestStageReview([last,first],'cand-1')?.stageReviewId).toBe('first')
    expect(latestStageReview([older,newest,{...newest,stageReviewId:'other-candidate',candidateId:'cand-2'}],'cand-1')?.stageReviewId)
      .toBe('newest')
    expect(latestStageReview([],'cand-1')).toBeNull()
  })
  it('recovers a failed batch through ordinary reads with the same facts',async()=>{
    const client=host({many:Promise.reject(new Error('batch unavailable'))})
    // `many` 是一个拒绝的 Promise：getMany 直接失败，必须走逐 Mission 的普通读取。
    const recovered=await readWorkBundlesFast(client,[mission])
    const ordinary=await readWorkBundle(host(),mission)
    expect(recovered.errors).toHaveLength(0)
    expect(recovered.bundles).toHaveLength(1)
    expect(recovered.bundles[0].tasks).toEqual(ordinary.tasks)
    expect(recovered.bundles[0].candidates).toEqual(ordinary.candidates)
    expect(recovered.bundles[0].reviews).toEqual(ordinary.reviews)
    expect(workControl(recovered.bundles[0])).toEqual(workControl(ordinary))
    expect(stageReviewFacts(recovered.bundles[0])).toEqual(stageReviewFacts(ordinary))
  })
})

describe('native sender preservation and replay',()=>{
  it('treats the visible edited body as confirmed while preserving the draft revision',()=>{
    const old={...emptyLocalThreadComposerDraft('t'),revision:7,body:'old',content:{version:2 as const,segments:[{kind:'text' as const,text:'old'}]}}
    saveLocalThreadComposerDraft(old)
    const prepared=prepareSendDraft('t','different')
    expect(prepared.revision).toBe(7)
    expect(prepared.body).toBe('different')
    expect(prepared.content.segments).toEqual([{kind:'text',text:'different'}])
  })
  it('freezes the captured quote snapshot into the Core send params instead of aliasing the draft',()=>{
    const quote:MessageQuoteSnapshot={version:1,quoteId:'quote-1',source:{scope:'camp',campId:'t',messageId:'message-source'},
      authorAtCapture:{type:'agent',agentId:'agent',displayName:'Helper'},text:'引用原文',format:'plain_text',
      capturedAt:'2026-11-13T00:00:00Z',sourceContentDigest:'sha256:source',
      locator:{projectionVersion:3,startScalar:2,endScalar:6,projectionDigest:'sha256:projection'},
      snapshotDigest:'sha256:snapshot'}
    const draft:ThreadComposerDraftView={...emptyLocalThreadComposerDraft('t'),body:'带引用和附件',quotes:[quote],
      replyIntent:{replyToThreadMessageId:'message-parent',targetState:'available',
        author:{authorType:'agent',authorId:'agent',displayName:'Helper',recipientAvailability:'available'},
        excerpt:'引用原文',recipientSelectionRequired:false},
      attachments:[{id:'11111111-1111-4111-8111-111111111111',sourcePath:'/tmp/quoted.txt',displayName:'quoted.txt',
        kind:'file',fileCount:1,mediaType:'text/plain',byteSize:12,previewKind:'none',availability:'available',
        pastedTextPreview:'粘贴开头',extractedText:'展开后的正文'}]}
    const params=threadMessageSendParams('cmd',draft)
    expect(params.quotes).toEqual([quote])
    expect(params.quotes).not.toBe(draft.quotes)
    expect(params.quotes[0]).not.toBe(quote)
    expect(params.quotes[0]?.source).not.toBe(quote.source)
    expect(params.quotes[0]?.authorAtCapture).not.toBe(quote.authorAtCapture)
    expect(params.quotes[0]?.locator).not.toBe(quote.locator)
    expect(params.replyToThreadMessageId).toBe('message-parent')
    expect(params.sourceAttachments).toEqual([{id:'11111111-1111-4111-8111-111111111111',sourcePath:'/tmp/quoted.txt',
      displayName:'quoted.txt',kind:'file',mediaType:'text/plain',observedByteSize:12,
      pastedTextPreview:'粘贴开头',extractedText:'展开后的正文'}])
    // The draft can keep changing after the request body was built; Core must still receive the capture.
    quote.text='被原地改写'
    quote.source.messageId='other-message'
    if(quote.authorAtCapture.type==='agent') quote.authorAtCapture.displayName='Other'
    quote.locator!.startScalar=999
    draft.quotes.push({...quote,quoteId:'quote-2'})
    expect(params.quotes).toEqual([{
      version:1,quoteId:'quote-1',source:{scope:'camp',campId:'t',messageId:'message-source'},
      authorAtCapture:{type:'agent',agentId:'agent',displayName:'Helper'},text:'引用原文',format:'plain_text',
      capturedAt:'2026-11-13T00:00:00Z',sourceContentDigest:'sha256:source',
      locator:{projectionVersion:3,startScalar:2,endScalar:6,projectionDigest:'sha256:projection'},
      snapshotDigest:'sha256:snapshot'}])
  })
  it('keeps the captured quote snapshot across local draft persistence and a body-only edit',()=>{
    const quote:MessageQuoteSnapshot={version:1,quoteId:'quote-persisted',source:{scope:'camp',campId:'quoted-draft',messageId:'message-source'},
      authorAtCapture:{type:'user',displayName:'Murray'},text:'捕获时的原文',format:'plain_text',
      capturedAt:'2026-11-13T00:00:00Z',sourceContentDigest:'sha256:source',snapshotDigest:'sha256:snapshot'}
    saveLocalThreadComposerDraft({...emptyLocalThreadComposerDraft('quoted-draft'),body:'原草稿',quotes:[quote],
      content:{version:2,segments:[{kind:'text',text:'原草稿'}]}})
    const loaded=loadLocalThreadComposerDraft('quoted-draft')
    expect(loaded?.quotes).toEqual([quote])
    expect(loaded?.quotes[0]).not.toBe(quote)
    const prepared=prepareSendDraft('quoted-draft','只改正文')
    expect(prepared.body).toBe('只改正文')
    expect(prepared.quotes).toEqual([quote])
    expect(prepared.quotes).not.toBe(loaded?.quotes)
  })
  it('keeps text after a rejected command and never declares success',async()=>{
    const request=vi.fn().mockResolvedValue({commandResult:{...applied,status:'rejected',code:'denied'}})
    await expect(sendThreadMessage(mockClient(request),{threadId:'t',text:'Keep me',files:[]})).rejects.toThrow()
    expect(loadLocalThreadComposerDraft('t')?.body).toBe('Keep me')
  })
  it('clears the actual draft only after an applied command receipt',async()=>{
    const request=vi.fn().mockResolvedValue({commandResult:applied})
    await sendThreadMessage(mockClient(request),{threadId:'t',text:'Send me',files:[]})
    expect(loadLocalThreadComposerDraft('t')).toBeNull()
  })
  it('replays the same command id after an ambiguous transport failure',async()=>{
    const request=vi.fn().mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce({commandResult:applied})
    const client=mockClient(request)
    await expect(sendThreadMessage(client,{threadId:'t',text:'Once',files:[]})).rejects.toThrow('connection lost')
    await sendThreadMessage(client,{threadId:'t',text:'Once',files:[]})
    expect(request.mock.calls[0][1].commandId).toBe(request.mock.calls[1][1].commandId)
  })
  it('keeps draft on a null command result',async()=>{
    const request=vi.fn().mockResolvedValue({commandResult:null})
    await expect(sendThreadMessage(mockClient(request),{threadId:'t',text:'Unknown',files:[]})).rejects.toThrow()
    expect(loadLocalThreadComposerDraft('t')?.body).toBe('Unknown')
  })
  it('fails before sending if an attachment has no controlled source path',()=>{
    const draft={...emptyLocalThreadComposerDraft('t'),attachments:[{id:'a',sourcePath:null}]} as unknown as ReturnType<typeof emptyLocalThreadComposerDraft>
    expect(()=>threadMessageSendParams('cmd',draft)).toThrow('来源')
  })
  it('does not collapse distinct files merely because name and size match',async()=>{
    const first=new File(['abc'],'same.txt'),second=new File(['xyz'],'same.txt')
    const prepare=vi.fn().mockResolvedValueOnce({id:'one',sourcePath:'/one',displayName:'same.txt',byteSize:3}).mockResolvedValueOnce({id:'two',sourcePath:'/two',displayName:'same.txt',byteSize:3})
    const client={...mockClient(vi.fn()),composerAttachments:{prepare}} as unknown as ThreadClient
    const draft=await stageDraftAttachments(client,emptyLocalThreadComposerDraft('t'),[first,second])
    expect(prepare).toHaveBeenCalledTimes(2);expect(draft.attachments).toHaveLength(2)
    await stageDraftAttachments(client,draft,[first,second]);expect(prepare).toHaveBeenCalledTimes(2)
  })
})

describe('group @ recipients',()=>{
  const segments=(draft:ThreadComposerDraftView)=>draft.content.segments
  it('writes one member atom per mentioned agent, deduped in mention order, before the body',()=>{
    const prepared=prepareSendDraft('group','@Nova @Iris 都看一下',['agent_nova','agent_iris','agent_nova'])
    expect(segments(prepared)).toEqual([
      {kind:'atom',atom:{type:'member',agentId:'agent_nova'}},
      {kind:'atom',atom:{type:'member',agentId:'agent_iris'}},
      {kind:'text',text:'@Nova @Iris 都看一下'}
    ])
  })
  it('keeps the single-recipient call shape and an unaddressed message working',()=>{
    expect(segments(prepareSendDraft('single','只给你','agent_nova'))).toEqual([
      {kind:'atom',atom:{type:'member',agentId:'agent_nova'}},
      {kind:'text',text:'只给你'}
    ])
    expect(segments(prepareSendDraft('nobody','大家看一下'))).toEqual([{kind:'text',text:'大家看一下'}])
  })
  it('drops blank ids and duplicates instead of writing a wildcard or a second mention',()=>{
    expect(segments(prepareSendDraft('blank','正文',['  ','agent_nova','agent_nova','']))).toEqual([
      {kind:'atom',atom:{type:'member',agentId:'agent_nova'}},
      {kind:'text',text:'正文'}
    ])
  })
  it('writes the @所有人 broadcast after the members it accompanies',()=>{
    expect(segments(prepareSendDraft('broadcast','开工',{memberAgentIds:['agent_nova','agent_iris'],allMembers:true}))).toEqual([
      {kind:'atom',atom:{type:'member',agentId:'agent_nova'}},
      {kind:'atom',atom:{type:'member',agentId:'agent_iris'}},
      {kind:'atom',atom:{type:'all_members'}},
      {kind:'text',text:'开工'}
    ])
  })
  it('reuses the preserved draft only when it already addresses the same people',()=>{
    saveLocalThreadComposerDraft({...emptyLocalThreadComposerDraft('reroute'),revision:4,body:'一起看',content:{version:2,segments:[
      {kind:'atom',atom:{type:'member',agentId:'agent_nova'}},{kind:'text',text:'一起看'}]}})
    // 同一具正文、同一个人：沿用已存草稿（版本与引用快照都保住）。
    expect(prepareSendDraft('reroute','一起看',['agent_nova'])).toEqual(loadLocalThreadComposerDraft('reroute'))
    // 同一句正文但改指别人：不能把上一个人的收件人拉回来。
    const rerouted=prepareSendDraft('reroute','一起看',['agent_iris'])
    expect(segments(rerouted)).toEqual([
      {kind:'atom',atom:{type:'member',agentId:'agent_iris'}},
      {kind:'text',text:'一起看'}
    ])
    expect(rerouted.revision).toBe(4)
  })
  it('puts every @mention atom where it is written instead of repeating the @text',()=>{
    const prepared=prepareSendDraft('inline','请 @Nova 和 @Iris 一起看',{mentions:[
      {agentId:'agent_nova',displayName:'Nova'},{agentId:'agent_iris',displayName:'Iris'}]})
    expect(segments(prepared)).toEqual([
      {kind:'text',text:'请 '},
      {kind:'atom',atom:{type:'member',agentId:'agent_nova'}},
      {kind:'text',text:' 和 '},
      {kind:'atom',atom:{type:'member',agentId:'agent_iris'}},
      {kind:'text',text:' 一起看'}
    ])
    // 正文只留一份 @：不再前置 atom 再带一遍完整 @原文。
    expect(prepared.body).toBe('请 @Nova 和 @Iris 一起看')
  })
  it('keeps a repeated @name as one atom and leaves the second occurrence as text',()=>{
    const prepared=prepareSendDraft('repeat','@Nova 先看，@Nova 再看',{mentions:[{agentId:'agent_nova',displayName:'Nova'}]})
    expect(segments(prepared)).toEqual([
      {kind:'atom',atom:{type:'member',agentId:'agent_nova'}},
      {kind:'text',text:' 先看，@Nova 再看'}
    ])
  })
  it('sends every deduped mention to Core while the legacy single recipient still works',async()=>{
    const request=vi.fn().mockResolvedValue({commandResult:applied})
    await sendThreadMessage(mockClient(request),{threadId:'group-send',text:'@Iris @Nova 一起看',files:[],recipients:{memberAgentIds:['agent_nova','agent_iris','agent_nova',' ']}})
    expect(request.mock.calls[0][1].content.segments).toEqual([
      {kind:'atom',atom:{type:'member',agentId:'agent_nova'}},
      {kind:'atom',atom:{type:'member',agentId:'agent_iris'}},
      {kind:'text',text:'@Iris @Nova 一起看'}
    ])
    const legacy=vi.fn().mockResolvedValue({commandResult:applied})
    await sendThreadMessage(mockClient(legacy),{threadId:'group-legacy',text:'只找你',files:[],recipientAgentId:'agent_nova'})
    expect(legacy.mock.calls[0][1].content.segments).toEqual([
      {kind:'atom',atom:{type:'member',agentId:'agent_nova'}},
      {kind:'text',text:'只找你'}
    ])
  })
})

describe('steer target eligibility matches Core active input', () => {
  const run = (over: Record<string, unknown> = {}) => ({
    id: 'run-1', agentId: 'agent_nova', status: 'queued', canSteer: true, executionEpoch: 0,
    cancelRequestedAt: null, ...over
  }) as unknown as AgentRunView
  const thread = (runs: AgentRunView[], over: Record<string, unknown> = {}) => ({
    thread: { id: 'th-1', defaultLeadAgentId: 'agent_nova' },
    members: [{ agentId: 'agent_nova', membershipStatus: 'active' }, { agentId: 'agent_iris', membershipStatus: 'active' }],
    agentRuns: runs, ...over
  }) as unknown as Pick<ThreadSnapshot, 'thread' | 'members' | 'agentRuns'>

  it('accepts a queued run whose epoch is still 0 because Core adds the claimed epoch', () => {
    expect(steerTargetsFor(thread([run()]), undefined, 'agent_nova')).toEqual([{ agentRunId: 'run-1', executionEpoch: 0 }])
  })

  it('keeps running/waiting epochs and never loosens canSteer, cancellation, epoch or ambiguity', () => {
    expect(steerTargetsFor(thread([
      run({ id: 'r1', status: 'running', executionEpoch: 2 }),
      run({ id: 'r2', agentId: 'agent_iris', status: 'waiting', executionEpoch: 1 })
    ]), { allMembers: true }, null)).toEqual([
      { agentRunId: 'r1', executionEpoch: 2 }, { agentRunId: 'r2', executionEpoch: 1 }
    ])
    expect(steerTargetsFor(thread([run({ canSteer: false })]), undefined, 'agent_nova')).toEqual([])
    expect(steerTargetsFor(thread([run({ cancelRequestedAt: '2026-12-27T00:00:00.000Z' })]), undefined, 'agent_nova')).toEqual([])
    expect(steerTargetsFor(thread([run({ executionEpoch: -1 })]), undefined, 'agent_nova')).toEqual([])
    expect(steerTargetsFor(thread([run({ status: 'running', executionEpoch: 0 })]), undefined, 'agent_nova')).toEqual([])
    expect(steerTargetsFor(thread([run({ status: 'waiting', executionEpoch: 0 })]), undefined, 'agent_nova')).toEqual([])
    expect(steerTargetsFor(thread([run({ id: 'a' }), run({ id: 'b' })]), undefined, 'agent_nova')).toEqual([])
    expect(steerTargetsFor(thread([run({ status: 'succeeded' })]), undefined, 'agent_nova')).toEqual([])
  })

  it('routes only the addressed agents from this thread snapshot', () => {
    const snap = thread([run({ id: 'r-nova' }), run({ id: 'r-iris', agentId: 'agent_iris' })])
    expect(steerTargetsFor(snap, { memberAgentIds: ['agent_iris'] }, 'agent_nova')).toEqual([{ agentRunId: 'r-iris', executionEpoch: 0 }])
    expect(steerTargetsFor(snap, { allMembers: false, memberAgentIds: [] }, 'agent_nova')).toEqual([{ agentRunId: 'r-nova', executionEpoch: 0 }])
    expect(steerTargetsFor(null, undefined, 'agent_nova')).toEqual([])
  })
})

describe('pending outbox transport boundary',()=>{
  it('enqueues transport uncertainty once with the frozen command and retains the draft',async()=>{
    const request=vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    const client=mockClient(request);const enqueue=vi.fn()
    await expect(sendThreadMessage(client,{threadId:'outbox-transport',text:'keep me',files:[]},enqueue)).rejects.toThrow('Failed to fetch')
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue.mock.calls[0]?.[0]).toMatchObject({threadId:'outbox-transport',text:'keep me',state:'unconfirmed'})
  })
  it('keeps two same-text commands distinct in the outbox and accepts the new row after ambiguity', async () => {
    const threadId = 'same-text-outbox'
    const request = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ commandResult: applied })
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ commandResult: applied })
    const client = mockClient(request)
    await expect(sendThreadMessage(client, { threadId, text: '同样一句', files: [] })).rejects.toThrow('Failed to fetch')
    await expect(sendThreadMessage(client, { threadId, text: '同样一句', files: [] })).resolves.toEqual({ threadMessageId: 'msg1' })
    expect(readOutbox(threadId)).toMatchObject([{ state: 'accepted' }])
    await expect(sendThreadMessage(client, { threadId, text: '同样一句', files: [] })).rejects.toThrow('Failed to fetch')
    expect(readOutbox(threadId)).toHaveLength(2)
    await expect(sendThreadMessage(client, { threadId, text: '同样一句', files: [] })).resolves.toEqual({ threadMessageId: 'msg1' })
    const rows = readOutbox(threadId)
    expect(rows).toHaveLength(2)
    expect(new Set(rows.map(row => row.commandId)).size).toBe(2)
    expect(rows.every(row => row.state === 'accepted')).toBe(true)
  })
  it('keeps an old ledger fingerprint untouched for the same commandId', async () => {
    const threadId = 'legacy-outbox'
    const fingerprint = JSON.stringify(threadMessageSendParams('', prepareSendDraft(threadId, '同样一句')))
    enqueueOutbox({
      id: 'legacy-cmd', threadId, text: '同样一句', fingerprint: 'legacy-fp', commandId: 'legacy-cmd',
      params: { commandId: 'legacy-cmd', threadId, sourceAttachments: [] }, state: 'unconfirmed', createdAt: '2026-12-27T00:00:00.000Z'
    })
    const request = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ commandResult: applied })
    const client = mockClient(request)
    ;(client as unknown as { editingRecovery: { set(key: string, value: unknown): void } }).editingRecovery
      .set(`loom-native-send:${threadId}`, { fingerprint, commandId: 'legacy-cmd' })
    await expect(sendThreadMessage(client, { threadId, text: '同样一句', files: [] })).rejects.toThrow('Failed to fetch')
    expect(readOutbox(threadId)).toMatchObject([{ id: 'legacy-cmd', fingerprint: 'legacy-fp', state: 'unconfirmed' }])
    await expect(sendThreadMessage(client, { threadId, text: '同样一句', files: [] })).resolves.toEqual({ threadMessageId: 'msg1' })
    expect(readOutbox(threadId)).toMatchObject([{ id: 'legacy-cmd', fingerprint: 'legacy-fp', state: 'accepted' }])
  })
  it('advances a pending outbox row through legal transitions when explicit retry is confirmed', async () => {
    const threadId = 'pending-retry-confirmed'
    const offline = Object.assign(new Error('offline'), { code: 'transport.unavailable' })
    const request = vi.fn().mockRejectedValueOnce(offline).mockResolvedValueOnce({ commandResult: applied })
    const client = mockClient(request)
    await expect(sendThreadMessage(client, { threadId, text: '稍后发送', files: [] })).rejects.toBe(offline)
    const before = readOutbox(threadId)
    expect(before).toMatchObject([{ state: 'pending' }])
    const { commandId, fingerprint } = before[0]!
    // Same text, same commandId: the explicit retry must reuse the pending row and confirm it.
    await expect(sendThreadMessage(client, { threadId, text: '稍后发送', files: [] })).resolves.toEqual({ threadMessageId: 'msg1' })
    expect(readOutbox(threadId)).toMatchObject([{ id: commandId, commandId, fingerprint, state: 'accepted' }])
  })
  it('does not fail a confirmed receipt when an injected enqueue left no outbox row', async () => {
    const threadId = 'injected-no-row'
    const request = vi.fn(async (_method: unknown, params: unknown) => {
      notifyUnconfirmedThreadSend(params)
      return { commandResult: applied }
    })
    const enqueue = vi.fn()
    const client = mockClient(request)
    await expect(sendThreadMessage(client, { threadId, text: '同样一句', files: [] }, enqueue)).resolves.toEqual({ threadMessageId: 'msg1' })
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(readOutbox(threadId)).toEqual([])
  })
  it('keeps M1 failed attachments out of a distinct new text send and restores them only on explicit retry', async () => {
    const threadId = 'fresh-draft-attachment'
    const file = new File(['abc'], 'note.txt', { type: 'text/plain' })
    const attachment = { id: '11111111-1111-4111-8111-111111111111', sourcePath: '/controlled/note.txt', displayName: 'note.txt', kind: 'file', fileCount: null, mediaType: 'text/plain', byteSize: 3, previewKind: 'none', availability: 'available' }
    const prepare = vi.fn().mockResolvedValue(attachment)
    const requests: Record<string, unknown>[] = []
    const request = vi.fn(async (_method: string, params: Record<string, unknown>) => {
      requests.push(params)
      if (requests.length === 1) return { commandResult: { ...applied, status: 'rejected', code: 'denied', payload: {} } }
      return { commandResult: applied }
    })
    const client = { ...mockClient(request), composerAttachments: { prepare } } as unknown as ThreadClient
    await expect(sendThreadMessage(client, { threadId, text: '第一条', files: [file], distinctAttempt: true, freshDraft: true })).rejects.toBeInstanceOf(LoomCommandRejected)
    expect((requests[0]!.sourceAttachments as unknown[])).toHaveLength(1)
    await expect(sendThreadMessage(client, { threadId, text: '第二条', files: [], distinctAttempt: true, freshDraft: true })).resolves.toEqual({ threadMessageId: 'msg1' })
    expect(requests[1]!.sourceAttachments).toEqual([])
    expect(JSON.stringify(requests[1]!.content)).toContain('第二条')
    await expect(sendThreadMessage(client, { threadId, text: '第一条', files: [file], freshDraft: true })).resolves.toEqual({ threadMessageId: 'msg1' })
    const retryAttachments = requests[2]!.sourceAttachments as Array<{ id: string }>
    expect(retryAttachments).toHaveLength(1)
    expect(retryAttachments[0]!.id).toBe(attachment.id)
  })
  it('clears an unrecoverable reloaded attempt with no outbox so unrelated new sends proceed', async () => {
    const threadId = 'stale-attempt-reload'
    const recovery = new Map<string, unknown>()
    const editing = { get: (key: string) => recovery.get(key), set: (key: string, value: unknown) => recovery.set(key, value) }
    const file = new File(['abc'], 'note.txt', { type: 'text/plain' })
    const attachment = { id: '22222222-2222-4222-8222-222222222222', sourcePath: '/controlled/note.txt', displayName: 'note.txt', kind: 'file', fileCount: null, mediaType: 'text/plain', byteSize: 3, previewKind: 'none', availability: 'available' }
    const first = { request: vi.fn().mockRejectedValue(new TypeError('Failed to fetch')), editingRecovery: editing,
      composerAttachments: { prepare: vi.fn().mockResolvedValue(attachment) } } as unknown as ThreadClient
    await expect(sendThreadMessage(first, { threadId, text: '带附件', files: [file], freshDraft: true })).rejects.toThrow('附件不能')
    expect(readOutbox(threadId)).toEqual([])
    expect((recovery.get(`loom-native-send:${threadId}`) as { commandId?: string })?.commandId).toBeTruthy()
    const request = vi.fn().mockResolvedValue({ commandResult: applied })
    const reloaded = { request, editingRecovery: editing } as unknown as ThreadClient
    await expect(sendThreadMessage(reloaded, { threadId, text: '新消息', files: [], distinctAttempt: true, freshDraft: true })).resolves.toEqual({ threadMessageId: 'msg1' })
    expect(request).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(request.mock.calls[0]![1].content)).toContain('新消息')
    expect(recovery.get(`loom-native-send:${threadId}`)).toBeNull()
  })
  it('returns the accepted receipt even when outbox storage fails after Core accepted', async () => {
    const threadId = 'accepted-storage-failure'
    const request = vi.fn(async (_method: string, params: unknown) => {
      notifyUnconfirmedThreadSend(params)
      ;(window.localStorage as Storage).setItem = () => { throw new Error('quota') }
      return { commandResult: applied }
    })
    const client = mockClient(request)
    await expect(sendThreadMessage(client, { threadId, text: '稍后', files: [] })).resolves.toEqual({ threadMessageId: 'msg1' })
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('preserves explicit retry identity and route when a restored outbox cannot be read', async () => {
    const threadId = 'recovered-offline'
    const request = vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce({ commandResult: applied })
    const client = mockClient(request)
    const input = { threadId, text: '补充', files: [], freshDraft: true }
    await expect(sendThreadMessage(client, { ...input, steerTargets: [{ agentRunId: 'r', executionEpoch: 2 }] })).rejects.toThrow('offline')
    const resumed = { ...client }
    window.localStorage.getItem = () => { throw new Error('storage blocked') }
    await expect(sendThreadMessage(resumed, { ...input, distinctAttempt: true })).rejects.toThrow('上一条消息')
    await expect(sendThreadMessage(resumed, input)).resolves.toEqual({ threadMessageId: 'msg1' })
    expect(request).toHaveBeenCalledTimes(2)
    expect(request.mock.calls[1]![1]).toEqual(request.mock.calls[0]![1])
  })
  it('never turns a queued identical message into a replay of an unconfirmed earlier send', async () => {
    const request = vi.fn().mockRejectedValueOnce(Object.assign(new Error('disconnected'), { code: 'transport.unavailable' }))
    const client = mockClient(request)
    const enqueue = vi.fn()
    await expect(sendThreadMessage(client, { threadId: 'same-text', text: '同样一句', files: [] }, enqueue)).rejects.toThrow('disconnected')
    await expect(sendThreadMessage(client, { threadId: 'same-text', text: '同样一句', files: [], distinctAttempt: true }, enqueue)).rejects.toThrow('上一条消息')
    expect(request).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledTimes(1)
  })
  it('never queues explicit Core rejection or local empty input',async()=>{
    const request=vi.fn().mockResolvedValue({commandResult:{...applied,status:'rejected'}})
    const client=mockClient(request);const enqueue=vi.fn()
    await expect(sendThreadMessage(client,{threadId:'outbox-reject',text:'rejected',files:[]},enqueue)).rejects.toThrow()
    await expect(sendThreadMessage(client,{threadId:'outbox-empty',text:'',files:[]},enqueue)).rejects.toThrow()
    expect(enqueue).not.toHaveBeenCalled()
  })
})

describe('pending approval resolution', () => {
  const pendingApproval: ActionApprovalView = {
    id: 'approval-1', actionId: 'action-1', actionKind: 'shell.command', actionSummary: '运行 npm test',
    canonicalInput: {}, reason: '这条命令会写入工作目录', agentRunId: 'run-1', agentId: 'agent',
    adapterKind: 'claude-code-cli', nativeMethod: null, requestDigest: null, permissionSemantics: 'core_enforced_v1',
    options: [
      { optionId: 'once', kind: 'allow_once', label: '允许一次', consequence: '只运行这一条命令', nativeResponseDigest: 'd1' },
      { optionId: 'session', kind: 'allow_session', label: '本次会话允许', consequence: '本会话不再询问', nativeResponseDigest: 'd2' }
    ],
    status: 'pending', requestedForUserId: 'local_user', resolvedByType: null, resolvedById: null,
    resolutionCode: null, version: 7, requestedAt: '2026-11-22T00:00:00.000Z', resolvedAt: null
  }
  const port = (request: ReturnType<typeof vi.fn>): RoomPort => ({
    request: mockClient(request).request,
    selectWorkspaceDirectory: async () => null,
    registerProject: async () => undefined,
    nativeDirectoryPicker: false
  })
  /** Core's real action.approval.resolve receipt. */
  const approvalReceipt = (status: 'applied' | 'rejected'): StoredCommandResult => ({
    commandId: 'approval-command',
    commandType: 'action.approval.resolve',
    status,
    code: status === 'rejected' ? 'approval.version_conflict' : 'approval.resolved',
    payload: status === 'rejected' ? { message: 'Approval version is stale' } : {
      approvalId: 'approval-1', actionId: 'action-1', decision: 'approved', optionId: 'session'
    },
    resultEntity: status === 'rejected' ? null : { entityType: 'approval', entityId: 'approval-1' },
    recordedAt: '2026-11-22T00:00:01.000Z'
  })
  /** Synthetic resolver branch only: Core's action.approval.resolve never emits accepted. */
  const syntheticAcceptedReceipt: StoredCommandResult = {
    ...approvalReceipt('applied'), status: 'accepted', code: 'synthetic.accepted'
  }
  const approvalSnapshot = { thread: { id: 'thread-1' }, approvals: [pendingApproval] }

  it('sends the exact pending version and selected option, and treats Core\'s applied approval.resolved receipt as success', async () => {
    const request = vi.fn().mockResolvedValue(approvalReceipt('applied'))
    const result = await resolveRoomPermission(port(request), {
      threadId: 'thread-1', approval: pendingApproval, optionId: 'session'
    })
    expect(result).toMatchObject({ status: 'applied', commandType: 'action.approval.resolve', code: 'approval.resolved' })
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('action.approvals.resolve', {
      commandId: expect.any(String),
      threadId: 'thread-1',
      approvalId: 'approval-1',
      expectedVersion: 7,
      optionId: 'session',
      reason: '用户选择原生选项：session。'
    })
  })

  it('accepts the synthetic accepted status as a resolver branch, not as a Core approval receipt', async () => {
    const request = vi.fn().mockResolvedValue(syntheticAcceptedReceipt)
    const result = await resolveRoomPermission(port(request), {
      threadId: 'thread-1', approval: pendingApproval, optionId: 'session'
    })
    expect(result).toMatchObject({ status: 'accepted', commandType: 'action.approval.resolve' })
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('never turns a rejected, missing or unrecognized receipt into success', async () => {
    const rejected = vi.fn().mockResolvedValue(approvalReceipt('rejected'))
    await expect(resolveRoomPermission(port(rejected), {
      threadId: 'thread-1', approval: pendingApproval, optionId: 'once'
    })).rejects.toBeInstanceOf(LoomCommandRejected)
    expect(rejected).toHaveBeenCalledTimes(1)

    const missing = vi.fn().mockResolvedValue(null)
    await expect(resolveRoomPermission(port(missing), {
      threadId: 'thread-1', approval: pendingApproval, optionId: 'once'
    })).rejects.toThrow('回执缺失')
    expect(missing).toHaveBeenCalledTimes(1)

    const unrecognized = vi.fn().mockResolvedValue({ ...approvalReceipt('applied'), status: 'pending' })
    await expect(resolveRoomPermission(port(unrecognized), {
      threadId: 'thread-1', approval: pendingApproval, optionId: 'once'
    })).rejects.toThrow('回执缺失')
    expect(unrecognized).toHaveBeenCalledTimes(1)
  })

  it('refreshes the room after Core\'s applied approval.resolved receipt', async () => {
    const request = vi.fn().mockResolvedValue(approvalReceipt('applied'))
    const refresh = vi.fn().mockResolvedValue(undefined)
    const result = await resolveApprovalAndRefresh({
      snapshot: approvalSnapshot, approvalId: 'approval-1', optionId: 'session',
      port: port(request), refresh
    })
    expect(result).toMatchObject({ status: 'applied', commandType: 'action.approval.resolve', code: 'approval.resolved' })
    expect(request).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('refreshes the room for the synthetic accepted branch without presenting it as Core wire', async () => {
    const request = vi.fn().mockResolvedValue(syntheticAcceptedReceipt)
    const refresh = vi.fn().mockResolvedValue(undefined)
    const result = await resolveApprovalAndRefresh({
      snapshot: approvalSnapshot, approvalId: 'approval-1', optionId: 'session',
      port: port(request), refresh
    })
    expect(result).toMatchObject({ status: 'accepted', commandType: 'action.approval.resolve' })
    expect(request).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('never refreshes the room for a rejected, missing or unrecognized approval receipt', async () => {
    for (const receipt of [
      approvalReceipt('rejected'),
      null,
      { ...approvalReceipt('applied'), status: 'pending' }
    ]) {
      const request = vi.fn().mockResolvedValue(receipt)
      const refresh = vi.fn().mockResolvedValue(undefined)
      await expect(resolveApprovalAndRefresh({
        snapshot: approvalSnapshot, approvalId: 'approval-1', optionId: 'session',
        port: port(request), refresh
      })).rejects.toThrow()
      expect(request).toHaveBeenCalledTimes(1)
      expect(refresh).not.toHaveBeenCalled()
    }
  })

  it('refuses an option the pending card never offered and sends no command', async () => {
    const request = vi.fn()
    await expect(resolveRoomPermission(port(request), {
      threadId: 'thread-1', approval: pendingApproval, optionId: 'not-offered'
    })).rejects.toThrow('不属于当前请求')
    expect(request).not.toHaveBeenCalled()

    await expect(resolveRoomPermission(port(request), {
      threadId: 'thread-1', approval: { ...pendingApproval, status: 'approved' }, optionId: 'once'
    })).rejects.toThrow('已处理')
    expect(request).not.toHaveBeenCalled()
  })
})

// bootstrap 只处理入口行与真实会话，不再拿名册做第二层筛选。
describe('bootstrap selection uses the conversation list Core returns', () => {
  const nova = { agentId: 'nova', displayName: 'Nova', presence: 'present', removedAt: null, memberOrder: 1, teamRole: 'Build' } as unknown as AgentProfile
  const iris = { agentId: 'iris', displayName: 'Iris', presence: 'present', removedAt: null, memberOrder: 2, teamRole: 'Review' } as unknown as AgentProfile

  it('builds an entry row for every member Core returns', () => {
    const items = conversationItems([nova, iris], navigation, [])
    expect(items.map(item => item.id)).toEqual(['agent:nova', 'agent:iris'])
    expect(items.every(item => item.threadId === null)).toBe(true)
  })

  it('picks the first entry row when there is no mission or real thread', () => {
    const items = conversationItems([nova, iris], navigation, [])
    expect(bootstrapSelection(items, [])?.agentId).toBe('nova')
  })

  it('prefers a real mission thread and never invents a conversation', () => {
    const withMission = conversationItems([nova], navigation, [mission])
    expect(bootstrapSelection(withMission, [mission])?.threadId).toBe('mission-thread')
  })

  it('reports the empty state when Core returns no live members', () => {
    expect(bootstrapSelection([], [])).toBeNull()
  })
})
