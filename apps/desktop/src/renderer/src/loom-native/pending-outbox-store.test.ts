import { beforeEach,expect,it,vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { deleteOutbox,enqueueOutbox,readOutbox,updateOutbox,type PendingRecord } from './pending-outbox-store'
import { applyOutboxCheck,checkOutboxDelivery,PendingInboxList } from './PendingInbox'
import { emptyComposer, transitionComposer } from './LoomApp'
import { settleOutboxAttempt } from './service'
import type { StoredCommandResult } from '@contracts'
it('checks delivery by replaying the exact saved send identity and params',async()=>{
 const record=row()
 const command={status:'accepted'}
 const request=vi.fn().mockResolvedValue({commandResult:command})
 const client={request} as unknown as import('../camp-client').ThreadClient
 expect(await checkOutboxDelivery(client,record)).toBe(command)
 expect(request).toHaveBeenCalledWith('thread.messages.send',record.params)
 expect(request.mock.calls[0]![1]).toBe(record.params)
 request.mockResolvedValue(null)
 await expect(checkOutboxDelivery(client,record)).rejects.toThrow('可能已送达')
 request.mockRejectedValue(new Error('offline'))
 await expect(checkOutboxDelivery(client,record)).rejects.toThrow('offline')
})

it('rechecks durable state before deleting a stale pending card',()=>{
 const r=row();enqueueOutbox(r,storage);updateOutbox(r,'sending',undefined,storage);updateOutbox(r,'accepted',undefined,storage)
 expect(()=>deleteOutbox(r,storage)).toThrow('检查')
 expect(readOutbox('t',storage)[0]?.state).toBe('accepted')
})
it('rejects reused identities with a different fingerprint and never loads a partial ledger',()=>{
 const r=row();enqueueOutbox(r,storage)
 expect(()=>enqueueOutbox({...r,fingerprint:'different'},storage)).toThrow('身份重复')
 data.set('loom.pending-outbox.v1:t',JSON.stringify([r,{...r,id:'two',fingerprint:'other'}]))
 expect(()=>readOutbox('t',storage)).toThrow('损坏')
 data.set('loom.pending-outbox.v1:t','not json')
 expect(()=>readOutbox('t',storage)).toThrow()
})
let data:Map<string,string>
beforeEach(()=>{data=new Map()})
const storage={getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>{data.set(k,v)},removeItem:(k:string)=>{data.delete(k)}}
const row=():PendingRecord=>({id:'one',threadId:'t',text:'hello',fingerprint:'f',commandId:'c',params:{threadId:'t',commandId:'c',sourceAttachments:[]},state:'pending',createdAt:'now'})
it('handles empty ledgers and deduplicates fingerprints',()=>{
 expect(readOutbox('t',storage)).toEqual([])
 enqueueOutbox(row(),storage);enqueueOutbox({...row(),id:'two'},storage)
 expect(readOutbox('t',storage)).toHaveLength(1)
})

it('a6_f33_0 handles empty ledgers and deduplicates fingerprints',()=>{
 expect(readOutbox('t',storage)).toEqual([])
 enqueueOutbox(row(),storage);enqueueOutbox({...row(),id:'other'},storage)
 expect(readOutbox('t',storage)).toHaveLength(1)
})

it('a6_f33_1 handles empty ledgers and deduplicates fingerprints',()=>{
 expect(readOutbox('t',storage)).toEqual([])
 enqueueOutbox(row(),storage);enqueueOutbox({...row(),id:'r009'},storage)
 expect(readOutbox('t',storage)).toHaveLength(1)
})

it('a6_f33_2 handles empty ledgers and deduplicates fingerprints',()=>{
 expect(readOutbox('t',storage)).toEqual([])
 enqueueOutbox(row(),storage);enqueueOutbox({...row(),id:'last'},storage)
 expect(readOutbox('t',storage)).toHaveLength(1)
})
it('keeps delivery uncertainty and never rolls accepted back',()=>{
 const r=row();enqueueOutbox(r,storage);updateOutbox(r,'sending',undefined,storage)
 expect(readOutbox('t',storage)[0]?.state).toBe('unconfirmed')
 updateOutbox(r,'accepted',undefined,storage)
 expect(()=>updateOutbox(r,'pending',undefined,storage)).toThrow()
 expect(()=>deleteOutbox({...r,state:'unconfirmed'},storage)).toThrow()
})
it('rejects malformed or attachment-bearing ledgers as a whole',()=>{
 data.set('loom.pending-outbox.v1:t','[{}]')
 expect(()=>readOutbox('t',storage)).toThrow('损坏')
 data.clear()
 expect(()=>enqueueOutbox({...row(),params:{...row().params,sourceAttachments:[{}]}},storage)).toThrow()
})
it('reports storage failures without pretending success',()=>{
 expect(()=>enqueueOutbox(row(),{...storage,setItem:()=>{throw new Error('blocked')}})).toThrow('blocked')
})
it('settles exact command locks and consumes only that failed original by commandId',()=>{
 const recovery=new Map<string,unknown>([[`loom-native-send:t`,{commandId:'c',fingerprint:'f'}]])
 const client={request:vi.fn(),editingRecovery:{get:(k:string)=>recovery.get(k),set:(k:string,v:unknown)=>recovery.set(k,v)}} as unknown as import('../camp-client').ThreadClient
 vi.stubGlobal('window',{localStorage:storage})
 try{
  const pendingRow={...row(),state:'unconfirmed' as const}
  enqueueOutbox(pendingRow,storage)
  expect(applyOutboxCheck(client,pendingRow,{status:'accepted'} as StoredCommandResult)).toBe('accepted')
  expect(recovery.get('loom-native-send:t')).toBeNull()
  expect(readOutbox('t',storage)[0]?.state).toBe('accepted')
  recovery.set('loom-native-send:t',{commandId:'other',fingerprint:'f'})
  settleOutboxAttempt(client,'t','c')
  expect(recovery.get('loom-native-send:t')).toMatchObject({commandId:'other'})
  const rejected={...pendingRow,id:'c2',commandId:'c2',fingerprint:'f2',params:{...pendingRow.params,commandId:'c2'}}
  recovery.set('loom-native-send:t',{commandId:'c2',fingerprint:'f2'})
  enqueueOutbox(rejected,storage)
  expect(applyOutboxCheck(client,rejected,{status:'rejected'} as StoredCommandResult)).toBe('rejected')
  expect(readOutbox('t',storage)[0]?.state).toBe('rejected')
  expect(recovery.get('loom-native-send:t')).toBeNull()
 } finally { vi.unstubAllGlobals() }
 const first={text:'同文',files:[],commandId:'c'}
 const second={text:'同文',files:[],commandId:'other'}
 let state=transitionComposer(emptyComposer(),{type:'edit',key:'t',patch:{text:'新稿'}})
 state=transitionComposer(state,{type:'fail',key:'t',failure:{message:'x',diagnostic:null},recovery:first})
 state=transitionComposer(state,{type:'fail',key:'t',failure:{message:'x',diagnostic:null},recovery:second})
 state=transitionComposer(state,{type:'fail',key:'isolated',failure:{message:'x',diagnostic:null},recovery:first})
 state=transitionComposer(state,{type:'consume-command',threadId:'t',commandId:'c'})
 expect(state.errors.get('isolated')?.recovery).toBe(first)
 expect(state.drafts.get('t')?.text).toBe('新稿')
 expect(state.errors.get('t')?.recoveries?.map(item=>item.commandId)).toEqual(['other'])
})
it('renders plain-language states, explicit actions and a collapsed completed list',()=>{
 const rows=(['pending','sending','unconfirmed','rejected','accepted'] as const).map(state=>({...row(),id:state,state}))
 const html=renderToStaticMarkup(createElement(PendingInboxList,{rows,onAction:()=>{}}))
 for(const label of ['还没发出','正在发送…','可能已送达，待确认','发送失败','已送达','检查是否送达','再检查一次'])expect(html).toContain(label)
 expect(html).toContain('<details>');expect(html).not.toContain('<details open')
 const empty=renderToStaticMarkup(createElement(PendingInboxList,{rows:[],onAction:()=>{}}))
 expect(empty).toContain('没有待发送的消息')
 expect(empty).toContain('不会自动重发')
 const broken=renderToStaticMarkup(createElement(PendingInboxList,{rows:[],loadError:'记录损坏',onAction:()=>{}}))
 expect(broken).toContain('role="alert"');expect(broken).not.toContain('没有待发送的消息')
})
