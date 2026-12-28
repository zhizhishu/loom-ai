import type { LoomArtifactPptxPreview } from '@contracts'
import type { ThreadClient } from '../camp-client'

export type ChatDeliveredFile = {
  relativePath: string; fileName: string; byteSize?: number; modifiedAt?: string; extension: string
  previewKind: 'xlsx' | 'docx' | 'pptx' | 'pdf' | 'html' | 'image' | 'markdown' | 'code' | 'binary'
  messageId?: string; runId?: string
}
type PreviewBase = { fileName: string; byteSize?: number }
export type ChatFilePreviewPayload = PreviewBase & (
  | { kind: 'pptx'; preview: LoomArtifactPptxPreview }
  | { kind: 'pdf'; bytesBase64: string; convertedFrom?: 'docx' }
  | { kind: 'xlsx'; bytesBase64: string; format: string }
  | { kind: 'image'; bytesBase64: string; mediaType: string }
  | { kind: 'html' | 'text'; text: string }
  | { kind: 'binary' }
)
const kinds = new Set(['xlsx','docx','pptx','pdf','html','image','markdown','code','binary'])
function safePath(path: string): boolean {
  return !!path && !/[\u0000-\u001f\u007f\\:]/u.test(path) &&
    path.split('/').every(s => !!s && !s.startsWith('.'))
}
function isFile(value: unknown): value is ChatDeliveredFile {
  if (!value || typeof value !== 'object') return false
  const f = value as Partial<ChatDeliveredFile>
  return typeof f.relativePath === 'string' && safePath(f.relativePath) &&
    f.fileName === f.relativePath.split('/').pop() && typeof f.extension === 'string' &&
    typeof f.previewKind === 'string' && kinds.has(f.previewKind) &&
    (f.byteSize === undefined || (Number.isSafeInteger(f.byteSize) && Number(f.byteSize) >= 0)) &&
    (f.modifiedAt === undefined || typeof f.modifiedAt === 'string')
}
function checkLocator(threadId: string, path?: string) {
  if (!threadId.trim() || (path !== undefined && !safePath(path))) throw new Error('文件不在当前会话的可用目录中。')
}
export async function loadThreadWorkspaceFiles(client: ThreadClient, threadId: string): Promise<ChatDeliveredFile[]> {
  checkLocator(threadId)
  const list = await client.request<unknown>('thread.workspace.files', { threadId })
  if (!Array.isArray(list)) throw new Error('会话没有返回文件清单。')
  const files = new Map<string,ChatDeliveredFile>()
  for (const f of list) if (isFile(f)) files.set(f.relativePath, f)
  return [...files.values()]
}
const imageTypes = new Set(['image/png','image/jpeg','image/gif','image/webp','image/avif','image/bmp','image/x-icon','image/vnd.microsoft.icon','image/svg+xml'])
export async function loadThreadWorkspaceFilePreview(client: ThreadClient, threadId: string, relativePath: string): Promise<ChatFilePreviewPayload> {
  checkLocator(threadId, relativePath)
  const p = await client.request<ChatFilePreviewPayload>('thread.workspace.file.preview', { threadId, relativePath })
  if (p?.fileName === relativePath.split('/').pop()) {
    switch (p.kind) {
      case 'binary': return p
      case 'text': case 'html': if (typeof p.text === 'string') return p; break
      case 'pdf': case 'xlsx': if (typeof p.bytesBase64 === 'string') return p; break
      case 'image': if (imageTypes.has(p.mediaType) && typeof p.bytesBase64 === 'string') return p; break
      case 'pptx': if (p.preview && ['ready','missing_dependency','conversion_failed'].includes(p.preview.status) &&
        Array.isArray(p.preview.slides) && p.preview.slides.every(s => s && typeof s.label === 'string' && typeof s.hidden === 'boolean' &&
          (typeof s.jpegBase64 === 'string' || s.jpegBase64 === null))) return p
    }
  }
  throw new Error('文件预览与请求不符，请重新打开。')
}
export function decodeFileBytes(base64: string): Uint8Array<ArrayBuffer> {
  const str = atob(base64)
  const bytes = new Uint8Array(str.length)
  for (let i=0; i<str.length; i++) bytes[i] = str.charCodeAt(i)
  return bytes
}
// Both transports authorize the same resource at the Host. Never navigate to a
// model URL or save a converted PDF / presentation image as the original.
export async function readChatFileDownload(client: ThreadClient, threadId: string, file: ChatDeliveredFile): Promise<Blob> {
  checkLocator(threadId, file.relativePath)
  const result = await client.request<{kind:string;fileName:string;bytesBase64:string;byteSize:number}>(
    'thread.workspace.file.preview', { threadId, relativePath:file.relativePath, download:true })
  if (result?.kind !== 'download' || result.fileName !== file.fileName || typeof result.bytesBase64 !== 'string') {
    throw new Error('未收到所选文件的原件。')
  }
  const bytes = decodeFileBytes(result.bytesBase64)
  if (result.byteSize !== bytes.length) throw new Error('原件未完整传输，请重试。')
  return new Blob([bytes], {type:'application/octet-stream'})
}
function escaped(text:string) { return text.replace(/[.*+?^$(){}\x7c[\]\\]/g,'\\$&') }

type DeliveryMessage = {id:string;text:string;createdAt:string;role:'assistant'|'user';runId?:string|null;endedAt?:string|null}
type Term = {f:ChatDeliveredFile;word:string;re?:RegExp}
function indexFiles(input:readonly ChatDeliveredFile[]) {
  const valid=input.filter(isFile),byPath=new Map<string,ChatDeliveredFile>()
  for (const f of valid) byPath.set(f.relativePath,f)
  const byName=new Map<string,ChatDeliveredFile|null>()
  for (const f of byPath.values()) byName.set(f.fileName,byName.has(f.fileName) ? null : f)
  const terms:Term[]=[]
  for (const f of byPath.values()) {
    if (f.relativePath.includes('/')) terms.push({f,word:f.relativePath})
    if (byName.get(f.fileName) === f) terms.push({f,word:f.fileName})
  }
  return {valid,byPath,byName,terms}
}
function extractIndexed(text:string, ix:ReturnType<typeof indexFiles>): ChatDeliveredFile[] {
  const found = new Map<ChatDeliveredFile,number>()
  const record = (f:ChatDeliveredFile|undefined|null,pos:number) => { if (f) found.set(f,Math.min(pos,found.get(f)??Infinity)) }
  const select = (raw:string, at:number, encoded=false) => {
    let path = raw.trim()
    try { if (encoded) path = decodeURIComponent(path) } catch { return }
    const qualified = path.includes('/') || path.includes('\\')
    path = path.replace(/\\/g,'/').replace(/^\.\//,'')
    if (safePath(path)) record(qualified ? ix.byPath.get(path) : ix.byName.get(path),at)
  }
  // Mask labels as well as destinations: an externally linked filename is not delivery.
  const mask = (s:string)=>' '.repeat(s.length)
  let rest = text.replace(/!?\[[^\]\n]*\]\(\s*(?:<([^>\n]+)>|([^\s)\n]+))(?:\s+["'][^"'\n]*["'])?\s*\)/gu,
    (all:string,a:string|undefined,b:string|undefined,pos:number) => {select(a??b??'',pos,true);return mask(all)})
  rest = rest.replace(/\x60([^\x60\n]+)\x60/gu,(all:string,path:string,pos:number)=>{select(path,pos);return mask(all)})
    .replace(/(?:[a-z][a-z\d+.-]*:(?:\/\/)?|\/\/)[^\s<>"'，。；）]+/giu,mask)
  const b='[*\\s\\[\\]()<>"\\x27，。；：、【】《》（）!?;,！]'
  for (const t of ix.terms) {
    if (!rest.includes(t.word)) continue
    const re = t.re ?? (t.re = new RegExp('(?:^|'+b+')('+escaped(t.word)+')(?=$|'+b+'|\\.(?=\\s|$))','u'))
    const m = re.exec(rest)
    if (m) record(t.f,m.index+m[0].length-t.word.length)
  }
  return [...found].sort((a,b)=>a[1]-b[1]).map(([f])=>f)
}
/** Message text can only select listed entries. An ambiguous basename, URL,
 * absolute path or unknown qualified path never falls back to its last segment. */
export function extractDeliveredFilesFromMessage(text:string, workspaceFiles:readonly ChatDeliveredFile[]): ChatDeliveredFile[] {
  return extractIndexed(text, indexFiles(workspaceFiles))
}
function ownerLookup(assistants:readonly DeliveryMessage[]) {
  const byId=new Map<string,DeliveryMessage>(),byRun=new Map<string,DeliveryMessage>()
  const pair=new Map<string,Map<string,DeliveryMessage>>()
  for (const m of assistants) {
    byId.set(m.id,m)
    if (!m.runId) continue
    byRun.set(m.runId,m)
    let runs=pair.get(m.id)
    if (!runs) { runs=new Map(); pair.set(m.id,runs) }
    runs.set(m.runId,m)
  }
  return (f:ChatDeliveredFile) => f.messageId ? (f.runId ? pair.get(f.messageId)?.get(f.runId) : byId.get(f.messageId))
    : (f.runId ? byRun.get(f.runId) : undefined)
}
/** Only the latest answered turn gets unmentioned files. A new user message,
 * absent/invalid timestamps or explicit provenance in another run closes the fallback. */
export function deliveredFilesByMessage(messages:readonly DeliveryMessage[],workspaceFiles:readonly ChatDeliveredFile[],nowMs=Date.now()):Map<string,ChatDeliveredFile[]> {
  const result = new Map<string,ChatDeliveredFile[]>(), seen = new Set<string>()
  const assistants = messages.filter(m=>m.role==='assistant')
  const owner = ownerLookup(assistants), ix = indexFiles(workspaceFiles)
  const last = messages.at(-1)
  const user = [...messages].reverse().find(m=>m.role==='user')
  const endOf = (m:DeliveryMessage|undefined) => Math.max(Date.parse(m?.createdAt??''),Date.parse(m?.endedAt??'')||0)
  const start = Date.parse(user?.createdAt??''), finish = endOf(last)
  const add = (id:string,f:ChatDeliveredFile) => { const list=result.get(id)??[]
    if (!list.some(existing=>existing.relativePath===f.relativePath)) list.push(f)
    result.set(id,list); seen.add(f.relativePath)
  }
  for (const m of assistants) {
    const spoken = endOf(m)
    for (const f of extractIndexed(m.text, ix)) {
      const updated = Date.parse(f.modifiedAt??'')
      // The current bytes may replace an older delivery at the same path. An old
      // mention must not consume a newly generated file from this turn.
      if (!f.messageId && !f.runId && Number.isFinite(updated) && (updated>spoken+60_000 || (spoken<start && updated>=start))) continue
      if ((!f.messageId||f.messageId===m.id)&&(!f.runId||f.runId===m.runId)) add(m.id,f)
    }
  }
  for (const f of ix.valid) {
    if (seen.has(f.relativePath)) continue
    if (f.messageId || f.runId) {
      const m = owner(f)
      if (m) add(m.id,f)
    } else if (last?.role==='assistant' && start<=finish) {
      const changed = Date.parse(f.modifiedAt??'')
      if (changed>=start && changed<=Math.min(nowMs,finish+60_000)) add(last.id,f)
    }
  }
  return result
}
