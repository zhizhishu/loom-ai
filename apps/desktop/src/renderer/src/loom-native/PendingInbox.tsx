// PiBot@6741737 host-core/pending-store.js:14 (STATES), 复制改写 of the state set.
import { useEffect, useRef, useState } from 'react'
import type { StoredCommandResult } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { SurfaceDialog } from './Controls'
import { deleteOutbox, readOutbox, updateOutbox, type PendingRecord } from './pending-outbox-store'
import { settleOutboxAttempt } from './service'
import { uiAttribute } from '../interface-language'
import { readErrorMessage } from '../error-message'
import './pending-inbox.css'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { Icon } from './icons'
export async function checkOutboxDelivery(client: ThreadClient, row: PendingRecord): Promise<StoredCommandResult> {
  const result=await client.request<{commandResult:StoredCommandResult}>('thread.messages.send',row.params)
  if(!result?.commandResult)throw new Error('可能已送达，请检查。')
  return result.commandResult
}
export function applyOutboxCheck(client: ThreadClient, row: PendingRecord, command: StoredCommandResult): 'accepted'|'rejected'|'unconfirmed' {
  const state=command.status==='accepted'||command.status==='applied'?'accepted':command.status==='rejected'?'rejected':'unconfirmed'
  try{updateOutbox(row,state,state==='rejected'?'发送未被接受，请检查消息内容。':undefined)}
  catch(cause){if(state==='unconfirmed')throw cause}
  if(state==='accepted'||state==='rejected')settleOutboxAttempt(client,row.threadId,row.commandId)
  return state
}
export function PendingInbox({open,client,threadIds,onClose,onAccepted,theme='day'}:{
  open:boolean;client:ThreadClient;threadIds:string[];onClose():void;onAccepted?(threadId:string, commandId:string):void;theme?:'day'|'night'
}) {
  const [rows,setRows]=useState<PendingRecord[]>([])
  const [errors,setErrors]=useState<Record<string,string>>({})
  const [loadError,setLoadError]=useState('')
  const [busy,setBusy]=useState(false)
  const [notice,setNotice]=useState('')
  const [readVersion,setReadVersion]=useState(0)
  const epoch=useRef(0)
  const inFlight=useRef(false)
  const signature=JSON.stringify(threadIds)
  useEffect(()=>{
    const current=++epoch.current
    setRows([]);setErrors({});setLoadError('');setNotice('')
    if(!open)return
    const reload=()=>{
      try{const next=threadIds.flatMap(id=>readOutbox(id))
        if(current===epoch.current){setRows(next);setLoadError('')}
      }catch(cause){setRows([]);setLoadError(String(cause))}
    }
    reload();window.addEventListener('loom-outbox-changed',reload)
    return()=>{epoch.current++;window.removeEventListener('loom-outbox-changed',reload)}
  },[open,client,signature,readVersion])
  const run=async(row:PendingRecord,action:'send'|'check'|'delete')=>{
    if(inFlight.current)return
    inFlight.current=true;setBusy(true);setNotice('')
    const rowKey=JSON.stringify([row.threadId,row.id])
    setErrors(previous=>{ const next={...previous};delete next[rowKey];return next })
    const current=epoch.current
    try{
      if(action==='delete'){
        deleteOutbox(row)
        settleOutboxAttempt(client,row.threadId,row.commandId)
        setNotice(uiAttribute("已删除待发送消息"))
      }
      else {
        if(action==='send')updateOutbox(row,'sending')
        const command=await checkOutboxDelivery(client,row)
        // A closed panel cancels its notice, not an authoritative receipt for this row.
        const state=applyOutboxCheck(client,row,command)
        if(state==='accepted')onAccepted?.(row.threadId,row.commandId)
        if(current!==epoch.current)return
        setNotice(state==='accepted'?uiAttribute("已确认送达"):state==='rejected'?uiAttribute("发送未被接受，请检查消息内容。"):uiAttribute("仍未确认送达"))
      }
    }catch(cause){
      if(current===epoch.current){
        let message=readErrorMessage(cause,uiAttribute("操作失败，请重试。"))
        if(action==='send')try{updateOutbox(row,'unconfirmed')}catch{message+=' '+uiAttribute("消息状态未能保存，请先检查是否送达。")}
        setErrors(e=>({...e,[rowKey]:message}))
      }
    }finally{inFlight.current=false;setBusy(false)}
  }
  return <SurfaceDialog open={open} onClose={onClose} theme={theme} title="待发送" description="离线时保留、尚未确认送达的消息">
    {(busy || notice) && <p role="status">{busy ? uiAttribute("正在处理消息，请稍候。") : notice}</p>}
    <PendingInboxList rows={rows} errors={errors} busy={busy} loadError={loadError} onRetry={() => setReadVersion(value=>value+1)} onAction={(row,action)=>void run(row,action)}/>
  </SurfaceDialog>
}

export function PendingInboxList({rows,errors={},busy=false,loadError='',onAction,onRetry}:{
  rows:PendingRecord[];errors?:Record<string,string>;busy?:boolean;loadError?:string;onRetry?():void
  onAction(row:PendingRecord,action:'send'|'check'|'delete'):void
}) {
  const key=(row:PendingRecord)=>JSON.stringify([row.threadId,row.id])
  const card=(row:PendingRecord)=><article key={key(row)}><p>{row.text}</p><small>{row.state==='pending'?'还没发出':row.state==='sending'?'正在发送…':row.state==='unconfirmed'?'可能已送达，待确认':row.state==='rejected'?'发送失败：'+(row.error||'请检查内容'):'已送达'}</small>
    {row.state==='pending'&&<><button type="button" disabled={busy} onClick={()=>onAction(row,'send')}>发送</button><button type="button" disabled={busy} onClick={()=>onAction(row,'delete')}>删除</button></>}
    {['unconfirmed','rejected'].includes(row.state)&&<button type="button" disabled={busy} onClick={()=>onAction(row,'check')}>{row.state==='rejected'?'再检查一次':'检查是否送达'}</button>}
    {errors[key(row)]&&<p role="alert">{errors[key(row)]}</p>}</article>
  return <section className="ln-pending-inbox">{loadError&&<><p role="alert">{loadError}</p>{onRetry&&<button type="button" disabled={busy} onClick={onRetry}>{uiAttribute("重试读取")}</button>}</>}
      {!rows.length&&!loadError&&<Empty><EmptyHeader><EmptyMedia variant="icon"><Icon name="inbox" size={18}/></EmptyMedia><EmptyTitle>没有待发送的消息</EmptyTitle><EmptyDescription>离线时发出的消息会暂存在这里，联网后可以继续发送。</EmptyDescription></EmptyHeader></Empty>}
      <p>不会自动重发。附件不能稍后自动重发，请重新选择文件。</p>
      {rows.filter(r=>r.state!=='accepted').map(card)}
      <details><summary>已完成 ({rows.filter(r=>r.state==='accepted').length})</summary>{rows.filter(r=>r.state==='accepted').map(card)}</details>
    </section>
}
