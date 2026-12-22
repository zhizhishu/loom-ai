import { useEffect, useRef, useState } from 'react'
import type { ThreadClient } from '../camp-client'
import type { ChatDeliveredFile } from './chat-file-delivery'
import { ChatFileBody, ChatFilePreviewDrawer, FileDownloadButton } from './ChatFilePreviewDrawer'
import { Icon } from './icons'
import './chat-file-delivery.css'

const labels:Record<ChatDeliveredFile['previewKind'],string>={
  xlsx:'电子表格',docx:'文档',pptx:'演示文稿',pdf:'PDF 文档',html:'交互网页',
  image:'图像',markdown:'Markdown 文档',code:'文本文件',binary:'文件'
}
function size(n:number|undefined) {
  if(n===undefined) return ''
  if(n<1024)return n+' B'
  if(n<1024*1024)return (n/1024).toFixed(1)+' KB'
  return (n/(1024*1024)).toFixed(1)+' MB'
}
export function ChatFileDeliveryCard({file,threadId,client,onOpenDrawer,onOpenFullscreen}:{
  file:ChatDeliveredFile;threadId:string;client:ThreadClient;onOpenDrawer:(file:ChatDeliveredFile)=>void;onOpenFullscreen?:(file:ChatDeliveredFile)=>void
}):React.JSX.Element {
  const element=useRef<HTMLElement>(null)
  const [near,setNear]=useState(false), [expanded,setExpanded]=useState(false),[full,setFull]=useState(false)
  useEffect(()=>{
    const el=element.current
    if(!el)return
    if(typeof IntersectionObserver==='undefined'){setNear(true);return}
    const observer=new IntersectionObserver(entries=>setNear(entries.some(e=>e.isIntersecting)),{rootMargin:'200px'})
    observer.observe(el);return ()=>observer.disconnect()
  },[])
  const mini=['pptx','html','image'].includes(file.previewKind)
  const openFull=()=>onOpenFullscreen ? onOpenFullscreen(file) : setFull(true)
  return <article ref={element} className="ln-cfd-card" data-kind={file.previewKind} aria-label={'交付文件：'+file.fileName}>
    <div className="ln-cfd-meta"><span className="ln-cfd-badge">{file.extension.replace(/^\./,'').toUpperCase()||'FILE'}</span>
      <div className="ln-cfd-title"><small>{labels[file.previewKind]}{file.byteSize!==undefined?' · '+size(file.byteSize):''}</small>
      <strong title={file.relativePath}>{file.fileName}</strong></div></div>
    {((mini && near)||expanded) && !full && <div className="ln-cfd-inline" data-expanded={expanded}><ChatFileBody {...{file,threadId,client}}
      compact={!expanded} onRequestExpand={openFull}/></div>}
    <div className="ln-cfd-actions">
      {file.previewKind!=='binary' && (!mini || file.previewKind==='html') && <button type="button" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
        <Icon name={expanded?'up':'down'} size={14}/>{expanded?'收起':file.previewKind==='html'?'展开交互':'快速预览'}</button>}
      {file.previewKind!=='binary' && <><button type="button" onClick={()=>onOpenDrawer(file)}><Icon name="panel" size={15}/>右侧预览</button>
        <button type="button" aria-label={'全屏预览：'+file.fileName} onClick={openFull}><Icon name="expand" size={15}/>全屏</button></>}
      <FileDownloadButton {...{file,threadId,client}}/></div>
    {full && <ChatFilePreviewDrawer {...{file,threadId,client}} initialFullscreen onClose={()=>setFull(false)}/>}
  </article>
}
