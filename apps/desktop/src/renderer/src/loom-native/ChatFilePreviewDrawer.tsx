/*! Interaction references (new React/LOOM transport implementation; no upstream module embedded):
 * movo dc2ca9da66dc8c0c670bb56671ff426fd3f2dfe8: ChatFilePreviewPanel.vue,
 * useChatFilePreview.ts, useChatArtifactActions.ts.
 * OpenMuse 76b71309f49e5055d216cc57e41a68ae660e3190: LibraryScreen.tsx (FileTile), Cards.tsx (ArtifactCard).
 * MIT License
 * 
 * Copyright (c) 2026 movo contributors
 * Copyright (c) 2026 OpenMuse Contributors
 * 
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * 
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * 
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { lazy, Suspense, useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { ThreadClient } from '../camp-client'
import { Icon } from './icons'
import { decodeFileBytes, loadThreadWorkspaceFilePreview, readChatFileDownload,
  type ChatDeliveredFile, type ChatFilePreviewPayload } from './chat-file-delivery'
import './chat-file-delivery.css'

const Ppt = lazy(() => import('./ArtifactPptxPreview').then(m=>({default:m.ArtifactPptxPreview})))
const Pdf = lazy(() => import('./ArtifactPdfPreview').then(m=>({default:m.ArtifactPdfPreview})))
const Sheet = lazy(() => import('./ArtifactXlsxPreview').then(m=>({default:m.ArtifactXlsxPreview})))
const Html = lazy(() => import('./HtmlSandboxViewer').then(m=>({default:m.HtmlSandboxViewer})))
type Context = { file: ChatDeliveredFile; threadId: string; client: ThreadClient }
type RenderSheet = (bytes:Uint8Array,fileName:string)=>React.JSX.Element
type Loaded = {client:ThreadClient; key:string; data?:ChatFilePreviewPayload; bytes?:Uint8Array; error?:string}
function why(error:unknown) {
  const detail=error instanceof Error ? error.message : ''
  const explanations:Record<string,string>={
    workspace_binding_changed:'会话目录已更换，请关闭预览后重新选择文件。',
    workspace_file_changed:'读取时文件有了新版本，请重新加载。',
    workspace_file_unavailable:'文件已移动，或此会话不再能访问它。',
    workspace_file_too_large:'文件超过服务的读取上限，无法在聊天中打开。',
    office_converter_missing:'连接的服务缺少 LibreOffice，暂不能预览 Word；仍可下载原件。',
    office_conversion_failed:'服务未能把这份 Word 转成预览，可下载原件查看。',
    workspace_not_text:'此文件不是可预览的文本，可下载原件查看。',
    workspace_text_not_utf8:'文件不是 UTF-8 文本，可下载原件查看。'
  }
  const code=Object.keys(explanations).find(key=>detail.includes(key))
  return code ? explanations[code] : detail || '暂时无法访问文件。'
}

export function FileDownloadButton({ file, threadId, client }: Context) {
  const [busy,setBusy] = useState(false), [error,setError] = useState('')
  const active = useRef(0), pending = useRef(false)
  useEffect(()=>{
    active.current++; pending.current=false; setBusy(false); setError('')
    return ()=>{active.current++;pending.current=false}
  },[client,threadId,file.relativePath,file.modifiedAt])
  async function save() {
    if (pending.current) return
    pending.current=true; setBusy(true);setError('')
    const version = active.current
    try {
      const blob = await readChatFileDownload(client,threadId,file)
      if (version!==active.current) return
      const url=URL.createObjectURL(blob), a=document.createElement('a')
      try { a.href=url;a.download=file.fileName;document.body.append(a);a.click() }
      finally { a.remove();window.setTimeout(()=>URL.revokeObjectURL(url),1000) }
    } catch (cause) { if (version===active.current) setError(why(cause)) }
    finally { if (version===active.current) {pending.current=false;setBusy(false)} }
  }
  return <><button type="button" onClick={()=>void save()} disabled={busy} aria-label={'下载原件：'+file.fileName}>
    <Icon name="download" size={15}/>{busy?'正在下载':'下载'}</button>{error && <small role="alert" className="ln-cfd-error">{error}</small>}</>
}

export function ChatFileBody({file,threadId,client,compact=false,renderXlsx,onRequestExpand}:Context & {
  compact?:boolean;renderXlsx?:RenderSheet;onRequestExpand?:()=>void
}) {
  const [retry,setRetry]=useState(0),[loaded,setLoaded]=useState<Loaded|null>(null)
  const key=JSON.stringify([threadId,file.relativePath,file.modifiedAt,file.byteSize,retry])
  useEffect(()=>{
    let current=true
    if (file.previewKind!=='binary') {
      void loadThreadWorkspaceFilePreview(client,threadId,file.relativePath).then(data=>{
        if (!current) return
        const bytes = data.kind==='pdf'||data.kind==='xlsx' ? decodeFileBytes(data.bytesBase64) : undefined
        setLoaded({client,key,data,bytes})
      }).catch(cause=>{if(current)setLoaded({client,key,error:why(cause)})})
    }
    return ()=>{current=false}
  },[client,key,threadId,file.relativePath,file.previewKind])
  if (file.previewKind==='binary') return <p className="ln-cfd-state">此格式不能在线预览，可下载原件查看。</p>
  const receipt=loaded?.client===client && loaded.key===key ? loaded : null
  const waiting=<p className="ln-cfd-state" role="status">正在打开文件…</p>
  if (!receipt) return waiting
  if (receipt.error) return <div className="ln-cfd-state" role="alert"><p>{receipt.error}</p><button type="button" onClick={()=>setRetry(n=>n+1)}>重新加载</button></div>
  const d=receipt.data, name=file.fileName
  if (!d) return waiting
  let body:React.ReactNode
  switch (d.kind) {
    case 'pptx':body=<Ppt fileName={name} preview={d.preview} compact={compact} onRequestExpand={onRequestExpand}/>;break
    case 'html':body=<Html fileName={name} text={d.text} compact={compact} onRequestExpand={onRequestExpand}/>;break
    case 'pdf':body=<Pdf fileName={name} bytes={receipt.bytes!} initialMode="page"/>;break
    case 'xlsx':body=renderXlsx ? renderXlsx(receipt.bytes!,name) : <Sheet fileName={name} bytes={receipt.bytes!}/>;break
    case 'image':body=<img className="ln-cfd-picture" alt={name} src={'data:'+d.mediaType+';base64,'+d.bytesBase64}/>;break
    case 'text':body=file.previewKind==='markdown' ? <article className="ln-cfd-md"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml
      components={{a:({children})=><span>{children}</span>,img:({alt})=><span>{alt}</span>,input:({checked})=><input type="checkbox" disabled checked={checked??false}/>}}>{d.text}</ReactMarkdown></article> :
      <pre className="ln-cfd-code">{d.text}</pre>;break
    default:body=<p className="ln-cfd-state">此格式不能在线预览，可下载原件查看。</p>
  }
  return <div className="ln-cfd-body" data-kind={d.kind} data-compact={compact}><Suspense fallback={waiting}>{body}</Suspense></div>
}

type DrawerProps = {file:ChatDeliveredFile|null;threadId:string;client:ThreadClient;onClose:()=>void;renderXlsx?:RenderSheet;initialFullscreen?:boolean;presentation?:'embedded'|'drawer'}
export function ChatFilePreviewDrawer(props:DrawerProps):React.JSX.Element|null {
  if (!props.file) return null
  return <OpenDrawer key={JSON.stringify([props.threadId,props.file.relativePath])} {...props} file={props.file}/>
}
function OpenDrawer({file,threadId,client,onClose,renderXlsx,initialFullscreen=false,presentation='embedded'}:DrawerProps & {file:ChatDeliveredFile}) {
  const [full,setFull]=useState(initialFullscreen),[width,setWidth]=useState<number|null>(null)
  const frame=useRef<HTMLElement>(null), drag=useRef<{x:number;width:number}|null>(null)
  const dialog=useRef<HTMLDialogElement>(null), id=useId()
  const modal=full||presentation==='drawer'
  useEffect(()=>{
    if (!modal) return
    const node=dialog.current
    const previous=document.activeElement
    if(node && !node.open) node.showModal()
    return ()=>{ if(node?.open) node.close(); if(previous instanceof HTMLElement && previous.isConnected) previous.focus() }
  },[modal])
  useEffect(()=>{
    if (full) return
    const handle = (e:KeyboardEvent)=>{
      if(e.key==='Escape'&&!e.defaultPrevented&&!document.fullscreenElement&&!document.querySelector('dialog[open]')) {e.preventDefault();onClose()}
    }
    window.addEventListener('keydown',handle)
    return ()=>window.removeEventListener('keydown',handle)
  },[full,onClose])
  function resize(n:number) {setWidth(Math.min(Math.max(260,n),Math.max(260,window.innerWidth-32)))}
  const exitFull=()=>initialFullscreen?onClose():setFull(false)
  const panel=<section className="ln-cfd-drawer" ref={frame} aria-labelledby={id} style={width!==null&&!full ? {'--chat-file-width':width+'px'} as CSSProperties : undefined}>
    {!full && <button className="ln-cfd-grip" aria-label="调整预览宽度" title="拖动调整宽度，或使用左右方向键" type="button"
      onPointerDown={e=>{if(e.button!==0)return;e.currentTarget.setPointerCapture(e.pointerId);drag.current={x:e.clientX,width:frame.current?.getBoundingClientRect().width??440}}}
      onPointerMove={e=>{if(drag.current)resize(drag.current.width+drag.current.x-e.clientX)}}
      onLostPointerCapture={()=>{drag.current=null}}
      onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();resize((frame.current?.clientWidth??440)+(e.key==='ArrowLeft'?40:-40))}}}/>}
    <header className="ln-cfd-header"><span className="ln-cfd-fileglyph"><Icon name="file" size={20}/></span>
      <div className="ln-cfd-title"><small>工作空间 / 文件预览</small><strong id={id} title={file.relativePath}>{file.fileName}</strong></div>
      <div className="ln-cfd-tools"><FileDownloadButton {...{file,client,threadId}}/>
        <button type="button" onClick={()=>full?exitFull():setFull(true)} aria-label={full?'退出全屏':'全屏预览'}><Icon name="expand" size={16}/></button>
        <button type="button" onClick={onClose} aria-label="关闭预览"><Icon name="close" size={17}/></button></div></header>
    <div className="ln-cfd-drawer-content"><ChatFileBody {...{file,client,threadId,renderXlsx}}/></div>
  </section>
  return modal && typeof document!=='undefined' ? createPortal(<dialog ref={dialog} aria-labelledby={id} className="ln-cfd-dialog" data-floating={!full}
    style={!full && width!==null ? {width:width+'px'} : undefined}
    onCancel={e=>{e.preventDefault();if(full)exitFull();else onClose()}}>{panel}</dialog>,document.body):panel
}
