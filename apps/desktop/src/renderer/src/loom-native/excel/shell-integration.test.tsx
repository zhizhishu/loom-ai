// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionApprovalView } from '@contracts'
import { WorkspaceDocuments, workspaceOfficeFile } from '../../FilePreviewPane'
import type { FilePreviewTabModel } from '../../FilePreviewContext'
import type { ThreadClient } from '../../camp-client'
import { resolveBatchApprovals } from '../LoomApp'
import type { RoomPort } from '../room-service'
import { ArtifactHtmlFrame } from '../ArtifactView'
import { ConversationView } from '../ConversationView'
import type { ConversationItem,ThreadSnapshot } from '../types'
import { FortuneExcelPreview } from './FortuneExcelPreview'

let root:Root, host:HTMLDivElement
beforeEach(()=>{vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);host=document.createElement('div');document.body.append(host);root=createRoot(host)})
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals()})
const file={relativePath:'out/账本.csv',fileName:'账本.csv',extension:'csv',previewKind:'xlsx'}
const a={id:'a',actionKind:'file_write',status:'pending',permissionSemantics:'core_enforced_v1',options:[{optionId:'core.deny',kind:'deny'}],version:7} as ActionApprovalView
const pick=[{approvalId:'a',optionId:'core.deny'}]
const tab={sourceRequest:{kind:'camp_workspace',threadId:'roomA',rawReference:file.relativePath},loadState:'ready',
  presentation:{fileName:file.fileName}} as FilePreviewTabModel

describe('Office surfaces',()=>{
  it('resolves only matching, local, authorized workspace references in the active thread',()=>{
    expect(workspaceOfficeFile(tab,'roomA')?.file).toMatchObject(file)
    expect(workspaceOfficeFile(tab,'roomB')).toBeNull()
    expect(workspaceOfficeFile({...tab,error:{code:'source_not_authorized',message:'No',retryable:false}},'roomA')).toBeNull()
    expect(workspaceOfficeFile({...tab,sourceRequest:{kind:'camp_workspace',threadId:'roomA',rawReference:'../'+file.relativePath}},'roomA')).toBeNull()
  })
  it('only lists after opening the document browser and does not apply a previous room response',async()=>{
    let finish!:(v:unknown)=>void
    const request=vi.fn().mockImplementationOnce(()=>new Promise(r=>{finish=r})).mockResolvedValueOnce([])
    const client={request} as unknown as ThreadClient
    await act(async()=>root.render(<WorkspaceDocuments threadId="roomA" client={client}/>))
    expect(request).not.toHaveBeenCalled()
    await act(async()=>host.querySelector('button')!.click())
    await act(async()=>root.render(<WorkspaceDocuments threadId="roomB" client={client}/>))
    await act(async()=>finish([file]))
    expect(host.textContent).not.toContain('账本.csv')
    await act(async()=>host.querySelector('button')!.click())
    expect(request.mock.calls).toEqual([['thread.workspace.files',{threadId:'roomA'}],['thread.workspace.files',{threadId:'roomB'}]])
    expect(host.textContent).toContain('没有可预览')
  })
  it('renders a real bounded table when a small workbook has no Worker / canvas',async()=>{
    vi.stubGlobal('Worker',undefined);vi.stubGlobal('CanvasRenderingContext2D',undefined)
    await act(async()=>root.render(<FortuneExcelPreview bytes={new TextEncoder().encode('账户,金额\n示例,007')} fileName="账本.csv"/>))
    await act(async()=>{await import('./simple-table');await new Promise(resolve=>setTimeout(resolve,10))})
    expect(host.querySelector('table')?.textContent).toContain('007')
  })
  it('opens a document from the real picker, renders the file, and requests bytes only from its room',async()=>{
    vi.stubGlobal('Worker',undefined);vi.stubGlobal('CanvasRenderingContext2D',undefined)
    const request=vi.fn().mockResolvedValueOnce([file]).mockResolvedValueOnce({kind:'xlsx',format:'csv',fileName:file.fileName,bytesBase64:btoa('proof,007')})
    const client={request} as unknown as ThreadClient
    await act(async()=>root.render(<WorkspaceDocuments threadId="roomA" client={client}/>))
    await act(async()=>host.querySelector('button')!.click())
    await act(async()=>{const sel=host.querySelector('select')!;sel.value=file.relativePath;sel.dispatchEvent(new Event('change',{bubbles:true}))})
    await act(async()=>{await import('../ArtifactXlsxPreview');await import('./FortuneExcelPreview');await import('./simple-table');await new Promise(resolve=>setTimeout(resolve,20))})
    expect(request.mock.calls).toEqual([['thread.workspace.files',{threadId:'roomA'}],['thread.workspace.file.preview',{threadId:'roomA',relativePath:file.relativePath}]])
    expect(host.querySelector('table')?.textContent).toContain('proof007')
  })
  it('uses the real compact dock only for the selected snapshot, not the old card or previous room',()=>{
    const noop=()=>{}
    const snapshot={thread:{id:'roomA',title:'测试',version:1},members:[],membershipReconciliations:[],tasks:[],memberCreations:[],messages:[],
      messageDeliveries:[],turns:[],agentRuns:[],executionEvidence:[],agentRunFileChanges:[],agentRunImages:[],approvals:[{...a,actionSummary:'例子'}],contextManifests:[],actions:[],timeline:[]} as unknown as ThreadSnapshot
    const render=(threadId:string)=>renderToStaticMarkup(<ConversationView item={{id:threadId,threadId,title:'测试'} as ConversationItem}
      snapshot={snapshot} agents={[]} bundles={[]} loading={false} sending={false} draft="" files={[]} error={null} onDraft={noop} onFiles={noop}
      onSend={noop} onProfile={noop} onArtifact={noop} onShowSidebar={noop} sidebarHidden={false} onShowWork={noop} inspectorHidden={true}
      onAttachment={noop} onResolveApproval={noop} approvalBusy={false} onToggleReview={noop}/>)
    const markup=render('roomA')
    expect(markup).toContain('ln-review-dock');expect(markup).not.toContain('ln-approval-request')
    expect(render('roomB')).not.toContain('ln-review-dock')
  })
  it('keeps archived HTML in the original opaque sandbox with no duplicate mode toolbar',()=>{
    const html=renderToStaticMarkup(<ArtifactHtmlFrame text="<p>archive</p>" fileName="a.html"/>)
    expect(html).toContain('data-testid="artifact-html-frame"');expect(html).toContain('sandbox="allow-scripts"')
    expect(html).not.toContain('allow-same-origin')
    // The trusted reader owns the only fullscreen control; the embedded viewer has no toolbar.
    expect(html).not.toMatch(/<iframe\b[^>]*\sallow(?:fullscreen)?(?:=|\s|>)/i)
    expect(html).not.toContain('ln-reader-toolbar')
    expect(html).not.toContain('<button')
  })
})

describe('shell approval transport',()=>{
  it('does not invent positive decisions; sends the checked denial and its exact version once',async()=>{
    const batch=vi.fn().mockResolvedValue({resolved:[{approvalId:'a',status:'denied'}],failed:[]})
    const request=vi.fn(), port={request} as unknown as RoomPort
    await expect(resolveBatchApprovals('roomA',[a],[{approvalId:'a',optionId:'allow_once'}],'reject',{request,resolveApprovalsBatch:batch},port)).rejects.toThrow()
    expect(batch).not.toHaveBeenCalled()
    await resolveBatchApprovals('roomA',[a],pick,'reject',{request,resolveApprovalsBatch:batch},port)
    expect(batch.mock.calls).toEqual([[{threadId:'roomA',decisions:[{...pick[0],expectedVersion:7}]}]])
    expect(request).not.toHaveBeenCalled()
  })
  it('does not replay an unknown or partial RPC outcome',async()=>{
    const request=vi.fn(),port={request} as unknown as RoomPort
    for (const batch of [vi.fn().mockRejectedValue(new Error('timeout')),vi.fn().mockResolvedValue({resolved:[],failed:[]})]) {
      await expect(resolveBatchApprovals('roomA',[a],pick,'reject',{request,resolveApprovalsBatch:batch},port)).rejects.toThrow()
      expect(request).not.toHaveBeenCalled()
    }
  })
  it('submits batch allow_once approvals via resolveBatchApprovals with exact version',async()=>{
    const approvable={...a,options:[{optionId:'core.deny',kind:'deny'},{optionId:'core.allow_once',kind:'allow_once'}]} as ActionApprovalView
    const batch=vi.fn().mockResolvedValue({resolved:[{approvalId:'a',status:'approved'}],failed:[]})
    const request=vi.fn(), port={request} as unknown as RoomPort
    await resolveBatchApprovals('roomA',[approvable],[{approvalId:'a',optionId:'core.allow_once'}],'approve',{request,resolveApprovalsBatch:batch},port)
    expect(batch.mock.calls).toEqual([[{threadId:'roomA',decisions:[{approvalId:'a',optionId:'core.allow_once',expectedVersion:7}]}]])
    expect(request).not.toHaveBeenCalled()
  })
  it('uses the original individual pathway only on definite unsupported method',async()=>{
    const batch=vi.fn().mockRejectedValue({code:-32601}),request=vi.fn().mockResolvedValue({status:'applied',payload:{approvalId:'a',optionId:'core.deny',decision:'denied'}})
    await resolveBatchApprovals('roomA',[a],pick,'reject',{request,resolveApprovalsBatch:batch},{request} as unknown as RoomPort)
    expect(request).toHaveBeenCalledTimes(1)
    expect(request.mock.calls[0][0]).toBe('action.approvals.resolve')
  })
})
