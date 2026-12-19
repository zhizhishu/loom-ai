/**
 * Browser-side OpenAI-compatible image adapter for the infinite canvas.
 *
 * The request shape, bounded response read and PNG/JPEG/WebP magic checks adapt
 * pi-desktop `packages/agent-runtime/src/image-generation/openai-images.ts` and
 * `download.ts` (MIT, commit 0844145986a974b04c10631244731f8cfa9aca9d,
 * THIRD_PARTY_NOTICES.md §31). Node `Buffer`, DNS pinning, `undici` and the
 * provider SDK are intentionally not ported: this module runs in the renderer
 * with native `fetch`, `Blob`, `FormData` and `AbortSignal` only.
 *
 * The hosted Web deployment serves `connect-src 'self'` (crates/loom-web/src/lib.rs);
 * this adapter does not bypass that policy. Direct provider calls work in the
 * desktop shell, while a hosted deployment needs its own same-origin image
 * proxy and that proxy URL belongs in the provider base-address field.
 */

export const MAX_CANVAS_IMAGE_BYTES = 16 * 1024 * 1024
const MAX_RESPONSE_BYTES = 48 * 1024 * 1024
const MAX_ERROR_BODY_BYTES = 64 * 1024

const ERROR = {
  endpoint: '服务地址无效，请填写以 http:// 或 https:// 开头的地址。',
  keyMissing: '请先填写图片密钥。',
  keyInvalid: '图片密钥包含无效字符，请重新填写。',
  modelMissing: '请先填写模型名称。',
  promptMissing: '请先写下画面描述。',
  cancelled: '请求已取消。',
  network: '网络连接失败：请检查服务地址或图片地址、跨域设置或站点连接限制；网页版可改用部署方提供的同源图片代理。',
  auth: '密钥无效或没有生图权限。',
  model: '当前模型不支持图片生成，请换用生图模型。',
  editModel: '该模型不支持参考图编辑，请换用支持编辑的模型。',
  endpointOrModel: '服务地址或模型不可用，请检查服务设置。',
  size: '图片尺寸不被服务接受，请调整尺寸后重试。',
  params: '模型或参数不被服务接受，请检查后重试。',
  editParams: '参考图请求未被服务接受，请检查模型和参数。',
  rate: '请求过于频繁或额度不足，请稍后重试。',
  unavailable: '服务暂时不可用，请稍后重试。',
  invalidResponse: '服务返回的内容无法识别。',
  invalidImageData: '图片数据无法识别。',
  tooLarge: '图片数据过大，请降低尺寸或稍后重试。',
  imageFormat: '图片格式不支持，仅支持 PNG、JPEG 或 WebP。',
  emptyResponse: '服务返回了空响应，请稍后重试。',
  download: '图片下载失败，请稍后重试。',
  unsafeUrl: '图片地址不安全。',
  emptyFile: '图片内容为空，请重新选择。',
  readFile: '图片读取失败，请重新选择。'
} as const

type ImageType = { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; extension: 'png' | 'jpg' | 'webp' }

/** Normalize a configured provider base URL into one fixed Images endpoint.
 *  The user must supply http(s); credentials, queries and fragments are refused
 *  so the API key can never become part of a URL, a cache key or a log line. */
export function canvasImageEndpoint(baseUrl: string, edit = false): string {
  let url: URL
  try { url = new URL(baseUrl.trim()) } catch { throw new Error(ERROR.endpoint) }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error(ERROR.endpoint)
  const path = url.pathname.replace(/\/+$/, '')
  // Keep the two protocol suffixes as literal paths: the browser gate and the
  // reviewed adapter both name `/images/generations` and `/images/edits`.
  url.pathname = `${path || '/v1'}${edit ? '/images/edits' : '/images/generations'}`
  return url.href
}

/** Read one local image for a reference upload and return a safe data URL.
 *  The file's MIME claim is ignored; magic bytes decide what LOOM accepts. */
export async function canvasImageData(file: Blob): Promise<string> {
  if (!file || typeof file.arrayBuffer !== 'function') throw new Error(ERROR.emptyFile)
  if (file.size === 0) throw new Error(ERROR.emptyFile)
  if (file.size > MAX_CANVAS_IMAGE_BYTES) throw new Error(ERROR.tooLarge)
  let bytes: Uint8Array
  try { bytes = new Uint8Array(await file.arrayBuffer()) } catch { throw new Error(ERROR.readFile) }
  if (!bytes.length) throw new Error(ERROR.emptyFile)
  const type = generatedImageType(bytes)
  return `data:${type.mimeType};base64,${base64FromBytes(bytes)}`
}

/** Generate one image through an OpenAI-compatible Images endpoint.
 *  With a reference image the request is a real multipart `/images/edits` one;
 *  otherwise it is JSON `/images/generations`. The returned value is always a
 *  data URL whose bytes were checked as PNG, JPEG or WebP. */
export async function generateCanvasImage(options: {
  baseUrl: string
  apiKey: string
  model: string
  size: string
  prompt: string
  reference?: string
  signal: AbortSignal
}): Promise<string> {
  const apiKey = options.apiKey.trim()
  const model = options.model.trim()
  const prompt = options.prompt.trim()
  const size = options.size.trim()
  if (!apiKey) throw new Error(ERROR.keyMissing)
  // A header value with CR/LF or non-ASCII bytes fails inside the browser's
  // Headers constructor, whose exception can quote the whole value. Validate
  // first so the key is never fed into that error path.
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new Error(ERROR.keyInvalid)
  if (!model) throw new Error(ERROR.modelMissing)
  if (!prompt) throw new Error(ERROR.promptMissing)
  throwIfAborted(options.signal)

  const reference = options.reference ? decodeImageDataUrl(options.reference) : null
  const endpoint = canvasImageEndpoint(options.baseUrl, reference !== null)
  const serviceOrigin = new URL(endpoint).origin
  const headers = new Headers({ Authorization: `Bearer ${apiKey}` })
  let body: BodyInit
  if (reference) {
    // OpenAI's edit route is multipart by contract. `image` rather than
    // `image[]` keeps the single-reference request accepted by compatible
    // providers that only implement the common single-image form.
    const form = new FormData()
    form.set('model', model)
    form.set('prompt', prompt)
    form.set('n', '1')
    if (size) form.set('size', size)
    // TS 5.9+ types `Uint8Array<ArrayBufferLike>` as a BlobPart mismatch; the
    // copied view gives the Blob a plain ArrayBuffer-backed byte sequence.
    form.set('image', new Blob([new Uint8Array(reference.bytes)], { type: reference.type.mimeType }), `reference.${reference.type.extension}`)
    body = form
  } else {
    const responseFormat = /^dall-e-[23]$/i.test(model) ? { response_format: 'b64_json' } : {}
    headers.set('Content-Type', 'application/json')
    body = JSON.stringify({ model, prompt, n: 1, ...(size ? { size } : {}), ...responseFormat })
  }

  // `redirect: 'error'` keeps the Authorization header on the one configured
  // endpoint. The browser never follows a provider redirect with the key.
  const response = await fetchOrThrow(endpoint, {
    method: 'POST', headers, body, signal: options.signal, redirect: 'error', credentials: 'omit'
  })
  if (!response.ok) throw await imageResponseError(response, reference !== null, options.signal)

  const payloadBytes = await boundedBytes(response, MAX_RESPONSE_BYTES, options.signal)
  let payload: unknown
  try { payload = JSON.parse(new TextDecoder().decode(payloadBytes)) } catch { throw new Error(ERROR.invalidResponse) }
  const data = payload && typeof payload === 'object' ? (payload as { data?: unknown }).data : null
  if (!Array.isArray(data) || data.length === 0 || data.length > 10) throw new Error(ERROR.invalidResponse)
  const first = data[0]
  if (!first || typeof first !== 'object') throw new Error(ERROR.invalidResponse)
  const item = first as { b64_json?: unknown; url?: unknown }
  let bytes: Uint8Array
  if (typeof item.b64_json === 'string') bytes = decodeBase64(item.b64_json)
  else if (typeof item.url === 'string') bytes = await downloadGeneratedImage(item.url, options.signal, serviceOrigin)
  else throw new Error(ERROR.invalidResponse)
  const type = generatedImageType(bytes)
  return `data:${type.mimeType};base64,${base64FromBytes(bytes)}`
}

async function fetchOrThrow(url: string, init: RequestInit, failure: string = ERROR.network): Promise<Response> {
  try {
    return await fetch(url, init)
  } catch (error) {
    if (init.signal?.aborted || (error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError'))
      throw new Error(ERROR.cancelled)
    throw new Error(failure)
  }
}

async function imageResponseError(response: Response, edit: boolean, signal: AbortSignal): Promise<Error> {
  if (signal.aborted) return new Error(ERROR.cancelled)
  const detail = await readErrorDetail(response, signal)
  if (response.status === 401 || response.status === 403) return new Error(ERROR.auth)
  if (response.status === 429) return new Error(ERROR.rate)
  if (response.status >= 500) return new Error(ERROR.unavailable)
  if (/(fine[-_ ]?tun|fine tune|finetun)/i.test(detail))
    return new Error(edit ? ERROR.editModel : ERROR.model)
  if (/model/i.test(detail) && /(not found|unsupported|not support|unknown|does not exist|invalid)/i.test(detail))
    return new Error(edit ? ERROR.editModel : ERROR.model)
  if (response.status === 404) return new Error(ERROR.endpointOrModel)
  if (/size/i.test(detail)) return new Error(ERROR.size)
  if (edit && (response.status === 400 || response.status === 422)) return new Error(ERROR.editModel)
  return new Error(edit ? ERROR.editParams : ERROR.params)
}

async function readErrorDetail(response: Response, signal: AbortSignal): Promise<string> {
  try {
    const bytes = await boundedBytes(response, MAX_ERROR_BODY_BYTES, signal)
    return new TextDecoder().decode(bytes).toLowerCase()
  } catch {
    return ''
  }
}

/** Stream a body with a hard byte cap. Content-Length is a hint only; the
 *  reader enforces the same limit when a server omits or under-reports it. */
async function boundedBytes(response: Response, max: number, signal: AbortSignal): Promise<Uint8Array> {
  throwIfAborted(signal)
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(ERROR.tooLarge)
  }
  if (!response.body) throw new Error(ERROR.emptyResponse)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      throwIfAborted(signal)
      const part = await reader.read()
      if (part.done) break
      total += part.value.length
      if (total > max) throw new Error(ERROR.tooLarge)
      chunks.push(part.value)
    }
  } catch (error) {
    if (signal.aborted || (error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError'))
      throw new Error(ERROR.cancelled)
    throw error
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  if (total === 0) throw new Error(ERROR.emptyResponse)
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
  return bytes
}

/** Fetch a provider-supplied image URL without forwarding the API key, cookies,
 *  credentials or referrer. Redirects are refused and the body stays capped. */
async function downloadGeneratedImage(raw: string, signal: AbortSignal, serviceOrigin: string): Promise<Uint8Array> {
  let url: URL
  try { url = new URL(raw) } catch { throw new Error(ERROR.unsafeUrl) }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password)
    throw new Error(ERROR.unsafeUrl)
  // Provider image URLs are untrusted input. A self-hosted service may return
  // its own LAN/loopback HTTP URL, so same-origin with the configured endpoint
  // stays allowed; every cross-origin result must be public HTTPS. Without a
  // browser DNS API, obvious local literals and local names are the strongest
  // check the renderer can make before fetching.
  if (url.origin !== serviceOrigin && (url.protocol !== 'https:' || privateImageHost(url.hostname)))
    throw new Error(ERROR.unsafeUrl)
  const response = await fetchOrThrow(url.href, {
    method: 'GET',
    headers: { Accept: 'image/png,image/jpeg,image/webp' },
    signal,
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer'
  })
  if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Error(ERROR.download) }
  return boundedBytes(response, MAX_CANVAS_IMAGE_BYTES, signal)
}

function privateImageHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true
  if (!host.includes('.') && !host.includes(':')) return true
  if (host.includes(':') && (host.startsWith('::') || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80') || host.startsWith('ff') || host.startsWith('2001:db8'))) return true
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!v4) return false
  if (v4.slice(1).some(part => part.length > 1 && part.startsWith('0'))) return true
  const [a, b] = [Number(v4[1]), Number(v4[2])]
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19))
    || (a === 192 && b === 0) || (a === 198 && b === 51 && Number(v4[3]) === 100) || (a === 203 && b === 0 && Number(v4[3]) === 113)
    || a >= 224
}

function decodeImageDataUrl(value: string): { bytes: Uint8Array; type: ImageType } {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]*={0,2})$/i.exec(value.trim())
  if (!match) throw new Error(ERROR.imageFormat)
  const bytes = decodeBase64(match[2])
  const type = generatedImageType(bytes)
  return { bytes, type }
}

function decodeBase64(data: string): Uint8Array {
  if (!data.length || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
    throw new Error(ERROR.invalidImageData)
  if (data.length > Math.ceil(MAX_CANVAS_IMAGE_BYTES / 3) * 4) throw new Error(ERROR.tooLarge)
  let binary: string
  try { binary = atob(data) } catch { throw new Error(ERROR.invalidImageData) }
  if (binary.length > MAX_CANVAS_IMAGE_BYTES) throw new Error(ERROR.tooLarge)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function base64FromBytes(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk)
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  return btoa(binary)
}

function generatedImageType(bytes: Uint8Array): ImageType {
  if (bytes.length > MAX_CANVAS_IMAGE_BYTES) throw new Error(ERROR.tooLarge)
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    && ascii(bytes, 12, 16) === 'IHDR')
    return { mimeType: 'image/png', extension: 'png' }
  if (bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9)
    return { mimeType: 'image/jpeg', extension: 'jpg' }
  if (bytes.length >= 16 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP')
    return { mimeType: 'image/webp', extension: 'webp' }
  throw new Error(ERROR.imageFormat)
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  let text = ''
  for (let index = start; index < end; index++) text += String.fromCharCode(bytes[index])
  return text
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error(ERROR.cancelled)
}
