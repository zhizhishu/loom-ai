// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadClient } from '../camp-client'
import { ChatFileDeliveryCard } from './ChatFileDeliveryCard'
import { ChatFileBody, ChatFilePreviewDrawer } from './ChatFilePreviewDrawer'
import { deliveredFilesByMessage, extractDeliveredFilesFromMessage, loadThreadWorkspaceFiles,
  loadThreadWorkspaceFilePreview, readChatFileDownload, type ChatDeliveredFile } from './chat-file-delivery'

function file(path:string, previewKind:ChatDeliveredFile['previewKind']='pdf', extras:Partial<ChatDeliveredFile>={}):ChatDeliveredFile {
  const name=path.split('/').at(-1)!
  return {relativePath:path,fileName:name,extension:name.split('.').at(-1)!,previewKind,...extras}
}
const clientFor=(request: ReturnType<typeof vi.fn>)=>({request} as unknown as ThreadClient)
const deck=file('slides/deck.pptx','pptx'), sheet=file('交付/快递登记表.xlsx','xlsx'), page=file('report.html','html')
const names=(text:string,files:ChatDeliveredFile[])=>extractDeliveredFilesFromMessage(text,files).map(f=>f.relativePath)
const ts=(sec:number)=>new Date(2_000_000+sec*1000).toISOString()
const msg=(role:'user'|'assistant',sec:number)=>({role,id:role+sec,text:'完成',createdAt:ts(sec)})

describe('delivery selection is a lookup, never a file locator from the message',()=>{
  it('resolves quoted paths, encoded relative links and plain names in mention order once',()=>{
    expect(names('下载：快递登记表.xlsx、[演示](slides/deck.pptx)。见 '+String.fromCharCode(96)+'report.html'+String.fromCharCode(96)+' 和 deck.pptx。',[page,deck,sheet])).toEqual([sheet.relativePath,deck.relativePath,page.relativePath])
    const spaces=file('out/Q1 (final).pdf')
    expect(names('[查看](<out/Q1%20%28final%29.pdf>)',[spaces])).toEqual([spaces.relativePath])
  })
  it('rejects ambiguous basenames, unknown qualified paths, foreign links and invented names',()=>{
    expect(names('deck.pptx; bogus/快递登记表.xlsx; [report.html](https://example.org/report.html); made-up.pdf; https://example.org/快递登记表.xlsx',[deck,file('deck.pptx','pptx'),sheet,page])).toEqual([])
    expect(names('slides/deck.pptx',[deck,file('deck.pptx','pptx')])).toEqual([deck.relativePath])
  })
  it('matches literal punctuation but not partial file extensions or filenames',()=>{
    const f=file('out/R+D(2).pdf')
    expect(names('R+D(2).pdf.',[f])).toEqual([f.relativePath])
    expect(names('XR+D(2).pdf R+D(2).pdf.old unknown/R+D(2).pdf',[f])).toEqual([])
  })
  it('uses the actual run end for a long streamed response and does not consume the new version on an old mention',()=>{
    const rows=[msg('user',1),{...msg('assistant',2),text:'**report.html**'},msg('user',5),{...msg('assistant',8),endedAt:ts(350)}]
    const updated=file('report.html','html',{modifiedAt:ts(310)})
    expect(names('**report.html**',[page])).toEqual(['report.html'])
    const selected=deliveredFilesByMessage(rows,[updated],Date.parse(ts(400)))
    expect(selected.has('assistant2')).toBe(false)
    expect(selected.get('assistant8')).toEqual([updated])
  })
  it('only associates unmentioned files from the last answered user turn; explicit provenance wins',()=>{
    const messages=[msg('user',0),{...msg('assistant',2),runId:'older'},msg('user',10),{...msg('assistant',13),runId:'current'}]
    const files=[file('old.pdf','pdf',{modifiedAt:ts(9)}),file('new.pdf','pdf',{modifiedAt:ts(11)}),
      file('future.pdf','pdf',{modifiedAt:ts(99)}),file('other.pdf','pdf',{messageId:'not-here',modifiedAt:ts(12)}),
      file('notes.txt','code',{runId:'older'})]
    const found=deliveredFilesByMessage(messages,files,Date.parse(ts(20)))
    expect(found.get('assistant13')).toEqual([files[1]])
    expect(found.get('assistant2')).toEqual([files[4]])
    expect(deliveredFilesByMessage([...messages,msg('user',21)],files).has('assistant13')).toBe(false)
    expect(deliveredFilesByMessage([msg('assistant',13)],files).size).toBe(0)
  })
  it('assigns unmentioned files in a shared run to the last assistant message',()=>{
    const messages=[msg('user',0),{...msg('assistant',1),id:'a1',runId:'shared'},{...msg('assistant',2),id:'a2',runId:'shared'}]
    const files=[file('run-only.pdf','pdf',{runId:'shared'}),file('first.pdf','pdf',{messageId:'a1',runId:'shared'}),
      file('first-only.pdf','pdf',{messageId:'a1'}),file('second.pdf','pdf',{messageId:'a2',runId:'shared'})]
    const found=deliveredFilesByMessage(messages,files,Date.parse(ts(100)))
    expect(found.get('a1')).toEqual([files[1],files[2]])
    expect(found.get('a2')).toEqual([files[0],files[3]])
  })
  it('does not match a file whose messageId and runId belong to different assistant messages',()=>{
    const messages=[msg('user',0),{...msg('assistant',1),id:'m1',runId:'r1'},{...msg('assistant',2),id:'m2',runId:'r2'}]
    const valid=file('valid.pdf','pdf',{messageId:'m1',runId:'r1'})
    const files=[file('conflict.pdf','pdf',{messageId:'m1',runId:'r2'}),valid,
      file('reverse.pdf','pdf',{messageId:'m2',runId:'r1'})]
    const found=deliveredFilesByMessage(messages,files,Date.parse(ts(100)))
    expect(found.get('m1')).toEqual([valid])
    expect(found.has('m2')).toBe(false)
    expect([...found.values()].flat()).toEqual([valid])
  })
  it('keeps the explicit time window including the 60s grace, nowMs cap and invalid path filter',()=>{
    const messages=[msg('user',0),{...msg('assistant',2),id:'a-last'}]
    const files=[file('start.pdf','pdf',{modifiedAt:ts(0)}),file('finish.pdf','pdf',{modifiedAt:ts(2)}),
      file('grace.pdf','pdf',{modifiedAt:ts(62)}),file('late.pdf','pdf',{modifiedAt:ts(63)}),
      file('before.pdf','pdf',{modifiedAt:ts(-1)}),file('invalid.pdf','pdf',{relativePath:'../invalid.pdf'})]
    expect(deliveredFilesByMessage(messages,files,Date.parse(ts(100))).get('a-last')).toEqual([files[0],files[1],files[2]])
    expect(deliveredFilesByMessage(messages,files,Date.parse(ts(61))).get('a-last')).toEqual([files[0],files[1]])
  })
  it('keeps a card on every message mentioning the same file in one run',()=>{
    const messages=[msg('user',0),{...msg('assistant',1),id:'a1',runId:'r',text:'见 x.pdf'},{...msg('assistant',2),id:'a2',runId:'r',text:'再次 x.pdf'}]
    const f=file('x.pdf')
    const found=deliveredFilesByMessage(messages,[f],Date.parse(ts(100)))
    expect(found.get('a1')).toEqual([f])
    expect(found.get('a2')).toEqual([f])
  })
  it('uses the later duplicate path for explicit text and the original order for fallback',()=>{
    const first=file('k.txt','code',{runId:'r',byteSize:1}),latest=file('k.txt','code',{runId:'r',byteSize:2})
    const files=[first,latest]
    const fallback=deliveredFilesByMessage([{...msg('assistant',0),id:'m',runId:'r'}],files,Date.parse(ts(100)))
    expect(fallback.get('m')?.[0]).toBe(first)
    const found=deliveredFilesByMessage([{...msg('assistant',0),id:'m',runId:'r',text:'k.txt'},{...msg('assistant',1),id:'n',runId:'r',text:'k.txt'}],files,Date.parse(ts(100)))
    expect([...found.keys()]).toEqual(['m','n'])
    expect(found.get('m')?.[0]).toBe(latest)
    expect(found.get('n')?.[0]).toBe(latest)
  })
})

describe('authorized transports',()=>{
  it('lists only exact relative records and uses the requested thread',async()=>{
    const request=vi.fn().mockResolvedValue([sheet,sheet,{...sheet,fileName:'different.xlsx'},file('../other.pdf'),null])
    expect(await loadThreadWorkspaceFiles(clientFor(request),'thread-A')).toEqual([sheet])
    expect(request).toHaveBeenCalledWith('thread.workspace.files',{threadId:'thread-A'})
  })
  it('requests original bytes, not rendered bytes, and validates the receipt',async()=>{
    const f=file('report.docx','docx')
    const request=vi.fn().mockResolvedValue({kind:'download',fileName:f.fileName,bytesBase64:'UEs=',byteSize:2})
    const blob=await readChatFileDownload(clientFor(request),'t',f)
    expect(blob.size).toBe(2); expect(request).toHaveBeenCalledWith('thread.workspace.file.preview',{threadId:'t',relativePath:f.relativePath,download:true})
    request.mockResolvedValue({kind:'pdf',fileName:f.fileName,bytesBase64:'UEs=',byteSize:2})
    await expect(readChatFileDownload(clientFor(request),'t',f)).rejects.toThrow('原件')
    request.mockResolvedValue({kind:'download',fileName:f.fileName,bytesBase64:'UEs=',byteSize:3})
    await expect(readChatFileDownload(clientFor(request),'t',f)).rejects.toThrow('完整')
  })
  it('rejects invalid selections locally and does not retry an unauthorized resource through a URL',async()=>{
    const req=vi.fn().mockRejectedValue(new Error('无权访问'))
    const c=clientFor(req)
    await expect(loadThreadWorkspaceFilePreview(c,'t','../past.txt')).rejects.toThrow()
    expect(req).not.toHaveBeenCalled()
    await expect(readChatFileDownload(c,'t',sheet)).rejects.toThrow('无权访问')
    expect(req).toHaveBeenCalledTimes(1)
  })
  it('refuses wrong-file preview receipts and image responses with an incompatible media type',async()=>{
    const request=vi.fn().mockResolvedValueOnce({kind:'html',fileName:'other.html',text:'no'})
      .mockResolvedValueOnce({kind:'image',fileName:'image.png',bytesBase64:'',mediaType:'text/html'})
    await expect(loadThreadWorkspaceFilePreview(clientFor(request),'t','page.html')).rejects.toThrow('不符')
    await expect(loadThreadWorkspaceFilePreview(clientFor(request),'t','image.png')).rejects.toThrow('不符')
  })
})

describe('chat card and drawer',()=>{
  let host:HTMLDivElement,root:Root
  beforeEach(()=>{vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);host=document.createElement('div');document.body.append(host);root=createRoot(host)})
  afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals()})
  it('expands an Office card on demand, invokes the real sheet render hook, and opens its drawer',async()=>{
    const onOpenDrawer=vi.fn(), request=vi.fn().mockResolvedValue({kind:'xlsx',fileName:sheet.fileName,bytesBase64:'UEs=',format:'xlsx'})
    const client=clientFor(request)
    await act(async()=>root.render(<ChatFileDeliveryCard file={sheet} threadId="t1" {...{client,onOpenDrawer}}/>))
    expect(request).not.toHaveBeenCalled()
    await act(async()=>host.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
    expect(request).toHaveBeenCalledWith('thread.workspace.file.preview',{threadId:'t1',relativePath:sheet.relativePath})
    await act(async()=>[...host.querySelectorAll('button')].find(b=>b.textContent?.includes('右侧预览'))!.click())
    expect(onOpenDrawer).toHaveBeenCalledWith(sheet)
    const renderer=vi.fn((bytes:Uint8Array,name:string)=><p>{name} / {bytes[0]}</p>)
    await act(async()=>root.render(<ChatFilePreviewDrawer file={sheet} threadId="t1" client={client} onClose={()=>{}} renderXlsx={renderer}/>))
    expect(renderer).toHaveBeenCalled();expect(host.textContent).toContain(sheet.fileName+' / 80')
  })
  it('renders the actual compact presentation and turns a page without opening the drawer',async()=>{
    await import('./ArtifactPptxPreview')
    vi.stubGlobal('IntersectionObserver',undefined)
    const request=vi.fn().mockResolvedValue({kind:'pptx',fileName:deck.fileName,preview:{status:'ready',missingDependency:null,error:null,
      slides:[{label:'one',hidden:false,jpegBase64:'AA=='},{label:'two',hidden:false,jpegBase64:'AQ=='}]}})
    const onOpenDrawer=vi.fn()
    await act(async()=>root.render(<ChatFileDeliveryCard file={deck} client={clientFor(request)} threadId="t" onOpenDrawer={onOpenDrawer}/>))
    expect(host.querySelector('.ln-slide-reader')?.getAttribute('data-compact')).toBe('true')
    const next=[...host.querySelectorAll('button')].find(b=>b.textContent==='›')!
    await act(async()=>next.click())
    expect(host.querySelector('.ln-slide-stage')?.getAttribute('data-page')).toBe('2')
    expect(onOpenDrawer).not.toHaveBeenCalled()
  })
  it('mounts authorized HTML in the actual isolated reader, switches to full screen, and returns focus to chat',async()=>{
    await import('./HtmlSandboxViewer')
    vi.stubGlobal('IntersectionObserver',undefined)
    const request=vi.fn().mockResolvedValue({kind:'html',fileName:page.fileName,text:'<p>hello</p>'})
    await act(async()=>root.render(<ChatFileDeliveryCard file={page} client={clientFor(request)} threadId="t" onOpenDrawer={()=>{}}/>))
    const frame=host.querySelector('iframe')
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts')
    expect(frame?.getAttribute('srcdoc')).toContain('Content-Security-Policy')
    expect(frame?.hasAttribute('src')).toBe(false)
    const expand=host.querySelector<HTMLButtonElement>('button[aria-label^="全屏预览"]')!
    expand.focus();await act(async()=>expand.click())
    expect(document.querySelector('dialog[open] iframe')?.getAttribute('sandbox')).toBe('allow-scripts')
    await act(async()=>document.querySelector<HTMLButtonElement>('dialog button[aria-label="关闭预览"]')!.click())
    expect(document.querySelector('dialog')).toBeNull();expect(document.activeElement).toBe(expand)
  })
  it('never displays late results from the previous thread and renders Markdown without network links',async()=>{
    const f=file('notes.md','markdown')
    let resolveOld!:(value:unknown)=>void
    const request=vi.fn().mockImplementationOnce(()=>new Promise(r=>{resolveOld=r}))
      .mockResolvedValueOnce({kind:'text',fileName:f.fileName,text:'**New report** ![figure](https://example.org/remote.png) [web](https://example.org/)'})
    const c=clientFor(request)
    await act(async()=>root.render(<ChatFileBody file={f} client={c} threadId="A"/>))
    await act(async()=>root.render(<ChatFileBody file={f} client={c} threadId="B"/>))
    await act(async()=>resolveOld({kind:'text',fileName:f.fileName,text:'private old report'}))
    expect(host.querySelector('strong')?.textContent).toBe('New report');expect(host.textContent).not.toContain('private old')
    expect(host.querySelector('img,a,iframe')).toBeNull()
  })
  it('shows authorization error, retries through the same client, and closes with Escape',async()=>{
    const f=file('notes.txt','code'), onClose=vi.fn()
    const request=vi.fn().mockRejectedValueOnce(new Error('无权访问')).mockResolvedValueOnce({kind:'text',text:'safe retry',fileName:f.fileName})
    await act(async()=>root.render(<ChatFilePreviewDrawer file={f} threadId="t" client={clientFor(request)} onClose={onClose}/>))
    expect(host.querySelector('[role=alert]')?.textContent).toContain('无权访问')
    await act(async()=>host.querySelector<HTMLButtonElement>('[role=alert] button')!.click())
    expect(host.querySelector('pre')?.textContent).toBe('safe retry')
    await act(async()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
