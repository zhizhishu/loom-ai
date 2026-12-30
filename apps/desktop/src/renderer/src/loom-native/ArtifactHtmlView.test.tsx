// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LoomArtifact, LoomCandidate, MissionRecord } from '@contracts'
import { ArtifactView, ArtifactHtmlFrame, ArtifactHtmlViewSwitch } from './ArtifactView'
import type { ArtifactQuote } from './artifact-quote'
import {
  ARTIFACT_HTML_FRAME_SANDBOX,
  artifactHtmlFrameDocument,
  type ArtifactPreviewState
} from './artifact-service'
import type { ArtifactSelection, WorkBundle } from './types'

/**
 * 网页成果的两态阅读面：`.html`/`.htm` 默认进隔离的视觉预览（sandbox 只放行脚本，Canvas 页面
 * 才能在运行时挂载），用户显式切到源码查看；两边读的是同一份归档文本。
 *
 * 三种 seam，各证明一件事：
 * - `renderToStaticMarkup` 证明开关与 iframe 自己画的标记：`sandbox="allow-scripts"`（没有
 *   same-origin）、srcdoc 里固定 doctype + 固定 CSP 在前、隔离文案。
 * - 真挂载（`createRoot` + `act`，happy-dom）证明切换行为：默认视觉、点源码换正文、点回视觉重挂、
 *   换一份成果回到默认视觉；也证明 markdown 走 AgentMarkdown 且只有一层 `ln-markdown`。
 * - 「当前工作区网页预览」用假的 FilePreview 上下文证明接线：请求是 `camp_workspace` 授权引用、
 *   没有上下文就不画按钮、打开失败会显示出来。它证明的是接线，不是真的读写工作区。
 * 脚本真的在 iframe 里跑起来、以及真实工作区文件的预览，仍要 E3 实机。
 */

const hoisted = vi.hoisted(() => ({
  client: { request: vi.fn() },
  readArtifactPreview: vi.fn(),
  filePreview: null as null | { open: (request: unknown) => Promise<unknown> }
}))

// 只替换真正发 RPC / 打文件预览的那两个端口：预览回执与打开结果由测试给出，渲染链路保持原样。
vi.mock('../camp-client', () => ({ useThreadClient: () => hoisted.client }))
vi.mock('../file-preview-access', () => ({ useOptionalFilePreview: () => hoisted.filePreview }))
vi.mock('./artifact-service', async importOriginal => ({
  ...(await importOriginal<typeof import('./artifact-service')>()),
  readArtifactPreview: hoisted.readArtifactPreview
}))
// 分享端口、Office/PDF 查看器都带自己的解析器与环境假设，与本轮的网页两态无关：
// 它们各自的用例（ArtifactPptxPreview.test.tsx、office-preview.test.ts）继续盖住那条链路。
vi.mock('./share-dialog', () => ({ useOpenShareDialog: () => null }))
vi.mock('./ArtifactPdfPreview', () => ({ ArtifactPdfPreview: () => null }))
vi.mock('./ArtifactXlsxPreview', () => ({ ArtifactXlsxPreview: () => null }))
vi.mock('./ArtifactPptxPreview', () => ({ ArtifactPptxPreview: () => null }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** Canvas 类页面：界面由内联脚本在运行时挂上去（没有脚本就是空白），另带一个外部图片探测。 */
const PAGE = '<!DOCTYPE html><html><head><title>报表</title></head><body><div id="root"></div>'
  + '<script>document.getElementById("root").textContent = "已挂载";</script>'
  + '<img src="https://example.invalid/track.png"></body></html>'
const FRAME_NOTE = '隔离预览：脚本在沙箱内运行、读不到应用数据；CDN、远程图片与接口请求被策略挡住。多文件网页请用「当前工作区网页预览」。'
const WORKSPACE_NOTE = '同名当前文件，不是归档；任务若在独立工作目录生成，此处可能没有该文件。'
const TOO_LARGE_NOTE = '该文件较大，暂不支持预览。'

const artifact = (relativePath: string, artifactId = 'file1'): LoomArtifact => ({
  artifactId, planId: 'p', taskId: 't', agentRunId: 'r', relativePath,
  sha256: 'a'.repeat(64), sizeBytes: PAGE.length, contentType: 'text/html',
  creatorId: 'a', createdAt: '2026-11-13T00:00:00Z'
})
const mission = { missionId: 'm', threadId: 'th', title: 'Real mission', runningAgentIds: [] } as unknown as MissionRecord
const bundleOf = (entry: LoomArtifact, candidates: LoomCandidate[] = []): WorkBundle => ({
  mission, plan: null, tasks: [], candidates, artifacts: [entry], reviews: [], verifications: []
})
const candidateOf = (candidateId: string, evidenceIds: string[], previousCandidateId: string | null = null, createdAt = '2026-11-13T00:00:00Z'): LoomCandidate => ({
  candidateId, taskId: 't', agentRunId: 'r', contentHash: 'a'.repeat(64), evidenceIds,
  acceptanceCriteria: { version: 'v1', criteria: [] }, previousCandidateId,
  verificationStatus: 'unverified', acceptanceStatus: 'pending', createdAt
})

const roots: Root[] = []
const originalCreateObjectURL = URL.createObjectURL
const originalRevokeObjectURL = URL.revokeObjectURL
// happy-dom 15 hangs inside HTMLIFrameElement.#loadPage upon DOM insertion whenever `srcdoc` is
// present. Static markup tests above verify the real `<iframe>` element; mounted switching tests
// use an inert DOM stand-in carrying the exact same attributes (real browser execution is verified
// in Playwright).
const originalCreateElement = document.createElement.bind(document)
beforeEach(() => {
  hoisted.filePreview = null
  URL.createObjectURL = vi.fn(() => 'blob:artifact-preview')
  URL.revokeObjectURL = vi.fn()
  vi.spyOn(document, 'createElement').mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
    if (tagName.toLowerCase() === 'iframe') {
      const stub = originalCreateElement('div', options)
      Object.defineProperty(stub, 'srcdoc', {
        configurable: true,
        get() { return stub.getAttribute('srcdoc') ?? '' },
        set(v: string) { stub.setAttribute('srcdoc', String(v)) }
      })
      return stub
    }
    return originalCreateElement(tagName, options)
  }) as typeof document.createElement)
})
afterEach(() => {
  vi.restoreAllMocks()
  URL.createObjectURL = originalCreateObjectURL
  URL.revokeObjectURL = originalRevokeObjectURL
})
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  document.body.innerHTML = ''
  hoisted.readArtifactPreview.mockReset()
})

/** 挂一份成果；预览回执由 mock 给出，等效应里的读取落定后才返回。 */
async function mount(path: string, state: ArtifactPreviewState, artifactId = 'file1', options: {
  onQuote?: (quote: ArtifactQuote) => void
  focusQuote?: ArtifactQuote | null
  candidate?: LoomCandidate | null
  candidates?: LoomCandidate[]
} = {}): Promise<{
  selection: ArtifactSelection
  root: Root
  onClose: ReturnType<typeof vi.fn>
}> {
  hoisted.readArtifactPreview.mockResolvedValue(state)
  const entry = artifact(path, artifactId)
  const candidates = options.candidates ?? (options.candidate ? [options.candidate] : [])
  const selection: ArtifactSelection = { artifact: entry, candidate: options.candidate ?? null, bundle: bundleOf(entry, candidates) }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  const onClose = vi.fn()
  await act(async () => {
    root.render(createElement(ArtifactView, {
      selection, onClose, onRefresh: async () => {}, focusQuote: options.focusQuote ?? null,
      ...(options.onQuote ? { onQuote: options.onQuote } : {})
    }))
  })
  await act(async () => {})
  return { selection, root, onClose }
}

/** Radix 的 Dialog 走 Portal，所以正文在 body 上，不在挂载容器里。 */
const query = <T extends Element>(selector: string): T | null => document.body.querySelector<T>(selector)
const frame = (): HTMLIFrameElement | null => query<HTMLIFrameElement>('[data-testid="artifact-html-frame"]')
const sourceButton = (): HTMLButtonElement | null => query<HTMLButtonElement>('[data-testid="artifact-html-source"]')
const visualButton = (): HTMLButtonElement | null => query<HTMLButtonElement>('[data-testid="artifact-html-visual"]')
const workspaceEntry = (): HTMLButtonElement | null => query<HTMLButtonElement>('[data-testid="artifact-workspace-preview"]')
const annotateButton = (): HTMLButtonElement | null => query<HTMLButtonElement>('[data-testid="artifact-annotate"]')
const annotationOverlay = (): HTMLDivElement | null => query<HTMLDivElement>('[data-testid="artifact-annotation-overlay"]')
const annotationEditor = (): HTMLDivElement | null => query<HTMLDivElement>('[data-testid="artifact-annotation-editor"]')
const annotationConfirm = (): HTMLButtonElement | null => query<HTMLButtonElement>('[data-testid="artifact-annotation-confirm"]')
const annotationHint = (): HTMLElement | null => query<HTMLElement>('[data-testid="artifact-annotation-hint"]')
const pointerEvent = (type: string, init: PointerEventInit = {}): PointerEvent => new PointerEvent(type, {
  bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: 0, clientY: 0, ...init
})
const placePin = async (overlay: HTMLElement, clientX = 100, clientY = 50): Promise<void> => {
  const rect = { left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
  overlay.setPointerCapture = vi.fn()
  overlay.hasPointerCapture = vi.fn(() => false)
  overlay.releasePointerCapture = vi.fn()
  overlay.getBoundingClientRect = () => rect
  const image = overlay.parentElement?.querySelector<HTMLImageElement>('img.ln-artifact-image')
  if (image) {
    Object.defineProperty(image, 'complete', { configurable: true, get: () => true })
    Object.defineProperty(image, 'naturalWidth', { configurable: true, get: () => 200 })
    Object.defineProperty(image, 'naturalHeight', { configurable: true, get: () => 100 })
    image.getBoundingClientRect = () => rect
  }
  await act(async () => { overlay.dispatchEvent(pointerEvent('pointerdown', { clientX, clientY })) })
  await act(async () => { overlay.dispatchEvent(pointerEvent('pointerup', { clientX, clientY })) })
}
const typeComment = async (value: string): Promise<void> => {
  const area = annotationEditor()!.querySelector<HTMLTextAreaElement>('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, value)
    area.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

/** 从静态标记里取回 srcdoc：属性值被 React 转义过，按同一套实体还原后才是原文。 */
function srcdocOf(markup: string): string {
  const value = /srcdoc="([^"]*)"/iu.exec(markup)?.[1] ?? '<missing srcdoc>'
  return value
    .replace(/&quot;/gu, '"')
    .replace(/&#x27;|&#39;/gu, "'")
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&amp;/gu, '&')
}

/** 一个按钮标签；只按名字取整段，不依赖属性顺序。 */
function buttonTag(markup: string, testId: string): string {
  return new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`, 'u').exec(markup)?.[0] ?? '<missing button>'
}

describe('the switch and the frame are drawn without a renderer of their own', () => {
  it('marks the active mode with aria-pressed and data-active', () => {
    const visual = renderToStaticMarkup(createElement(ArtifactHtmlViewSwitch, { mode: 'visual', onChange: () => {} }))
    expect(visual).toContain('role="group"')
    expect(visual).toContain('aria-label="网页视图"')
    expect(buttonTag(visual, 'artifact-html-visual')).toContain('data-active="true"')
    expect(buttonTag(visual, 'artifact-html-visual')).toContain('aria-pressed="true"')
    expect(buttonTag(visual, 'artifact-html-source')).toContain('data-active="false"')
    expect(buttonTag(visual, 'artifact-html-source')).toContain('aria-pressed="false"')
    expect(visual).toContain('网页预览')
    expect(visual).toContain('源码查看')
    const source = renderToStaticMarkup(createElement(ArtifactHtmlViewSwitch, { mode: 'source', onChange: () => {} }))
    expect(buttonTag(source, 'artifact-html-source')).toContain('data-active="true"')
    expect(buttonTag(source, 'artifact-html-visual')).toContain('data-active="false"')
  })

  it('runs scripts in an opaque origin and keeps the fixed CSP ahead of the archived page', () => {
    const html = renderToStaticMarkup(createElement(ArtifactHtmlFrame, { text: PAGE, fileName: 'report.html' }))
    const iframeTag = /<iframe\b[^>]*data-testid="artifact-html-frame"[^>]*>/u.exec(html)?.[0] ?? ''
    expect(iframeTag).toContain('data-testid="artifact-html-frame"')
    expect(iframeTag).toContain('sandbox="allow-scripts"')
    expect(iframeTag).not.toContain('allow-same-origin')
    expect(html).toContain('data-testid="artifact-html-frame"')
    // 只放行脚本：Canvas 能挂载，但没有 same-origin / 表单 / 弹窗 / 顶层跳转。
    expect(html).toContain('sandbox="allow-scripts"')
    expect(html).not.toContain('allow-same-origin')
    expect(html).not.toContain('allow-forms')
    expect(html).not.toContain('allow-popups')
    expect(html).not.toContain('allow-top-navigation')
    expect(html).toMatch(/referrerpolicy="no-referrer"/iu)
    expect(html).toContain('data-html-view="visual"')
    expect(html).toContain(FRAME_NOTE)
    // srcdoc：固定 doctype 在最前，然后固定 CSP，然后原件逐字符保留（内联脚本还在里面）。
    const srcdoc = srcdocOf(html)
    expect(srcdoc).toBe(artifactHtmlFrameDocument(PAGE))
    expect(srcdoc.startsWith('<!doctype html>')).toBe(true)
    expect(srcdoc).toContain("script-src 'unsafe-inline'")
    expect(srcdoc.endsWith(PAGE)).toBe(true)
    expect(ARTIFACT_HTML_FRAME_SANDBOX).toBe('allow-scripts')
  })
})

describe('a web page opens on the isolated preview and switches to its source', () => {
  it('defaults to the visual preview with the archived page inside', async () => {
    await mount('out/report.html', { status: 'ready', text: PAGE })
    const element = frame()
    expect(element).not.toBeNull()
    expect(element!.getAttribute('sandbox')).toBe('allow-scripts')
    const srcdoc = element!.getAttribute('srcdoc') ?? ''
    expect(srcdoc).toBe(artifactHtmlFrameDocument(PAGE))
    expect(srcdoc.startsWith('<!doctype html>')).toBe(true)
    expect(srcdoc.endsWith(PAGE)).toBe(true)
    expect(srcdoc).toContain("connect-src 'none'")
    expect(element!.getAttribute('referrerpolicy')).toBe('no-referrer')
    expect(visualButton()?.getAttribute('aria-pressed')).toBe('true')
    expect(sourceButton()?.getAttribute('aria-pressed')).toBe('false')
    expect(document.body.textContent).toContain(FRAME_NOTE)
  })

  it('shows the untouched archived text in source mode and re-mounts the frame on the way back', async () => {
    await mount('out/report.html', { status: 'ready', text: PAGE })
    await act(async () => { sourceButton()!.click() })
    expect(frame()).toBeNull()
    const pre = query<HTMLPreElement>('pre[data-html-view="source"]')
    expect(pre?.textContent).toBe(PAGE)
    expect(sourceButton()?.getAttribute('aria-pressed')).toBe('true')
    expect(document.body.textContent).not.toContain(FRAME_NOTE)

    await act(async () => { visualButton()!.click() })
    expect(frame()?.getAttribute('srcdoc')).toBe(artifactHtmlFrameDocument(PAGE))
  })

  it('returns to the visual entry when another page opens', async () => {
    const other = '<html><body><p>第二份</p></body></html>'
    const { root } = await mount('out/report.html', { status: 'ready', text: PAGE })
    await act(async () => { sourceButton()!.click() })
    expect(frame()).toBeNull()
    hoisted.readArtifactPreview.mockResolvedValue({ status: 'ready', text: other })
    const next = artifact('out/landing.htm', 'file2')
    await act(async () => {
      root.render(createElement(ArtifactView, {
        selection: { artifact: next, candidate: null, bundle: bundleOf(next) },
        onClose: () => {}, onRefresh: async () => {}
      }))
    })
    await act(async () => {})
    expect(frame()?.getAttribute('srcdoc')).toBe(artifactHtmlFrameDocument(other))
  })

  it('keeps an empty page from drawing a blank frame', async () => {
    await mount('out/empty.html', { status: 'ready', text: '   \n' })
    expect(frame()).toBeNull()
    expect(query('[data-reason="empty"]')).not.toBeNull()
  })
})

describe('the trusted reader owns presentation, not the guest frame', () => {
  const button = (name: string) => query<HTMLButtonElement>(`.ln-artifact-head [aria-label="${name}"]`)!
  const escape = async () => {
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
  }
  const originalOwner = Object.getOwnPropertyDescriptor(document, 'fullscreenElement')
  const originalExit = Object.getOwnPropertyDescriptor(document, 'exitFullscreen')
  afterEach(() => {
    if (originalOwner) Object.defineProperty(document, 'fullscreenElement', originalOwner)
    else Reflect.deleteProperty(document, 'fullscreenElement')
    if (originalExit) Object.defineProperty(document, 'exitFullscreen', originalExit)
    else Reflect.deleteProperty(document, 'exitFullscreen')
  })

  it('restores focus level by level without re-reading or reloading the guest, and never exits another owner', async () => {
    const { onClose } = await mount('out/report.html', { status: 'ready', text: PAGE })
    const host = query<HTMLDivElement>('.ln-artifact-reader')!
    const guest = frame()!
    let owner: Element | null = null
    const request = vi.fn(async () => { owner = host })
    const exit = vi.fn(async () => { owner = null })
    Object.defineProperty(host, 'requestFullscreen', { value: request })
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => owner })
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exit })
    await act(async () => { button('展开面板').click() })
    const trigger = button('全屏查看')
    expect(host.querySelectorAll('button[aria-label="全屏查看"]')).toHaveLength(1)
    expect(host.querySelector('.ln-artifact-media button')).toBeNull()
    await act(async () => { trigger.click() })
    expect(request).toHaveBeenCalledTimes(1)
    expect(host.dataset.full).toBe('true')
    expect(document.fullscreenElement).toBe(host)
    expect(frame()).toBe(guest)
    expect(guest.getAttribute('sandbox')).toBe('allow-scripts')
    expect(guest.hasAttribute('allowfullscreen')).toBe(false)
    expect(guest.hasAttribute('allow')).toBe(false)
    await escape()
    expect(exit).toHaveBeenCalledTimes(1)
    expect(host.dataset.full).toBeUndefined()
    expect(host.dataset.expanded).toBe('true')
    expect(document.activeElement).toBe(trigger)
    await escape()
    expect(host.dataset.expanded).toBeUndefined()
    expect(document.activeElement).toBe(button('展开面板'))
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => { trigger.click() })
    owner = document.createElement('video')
    await act(async () => { document.dispatchEvent(new Event('fullscreenchange')) })
    expect(host.dataset.full).toBeUndefined()
    expect(exit).toHaveBeenCalledTimes(1)
    expect(frame()).toBe(guest)
    expect(hoisted.readArtifactPreview).toHaveBeenCalledTimes(1)
  })

  it('uses the same host as a removable fallback after a denied native request', async () => {
    const { onClose } = await mount('out/report.html', { status: 'ready', text: PAGE })
    const host = query<HTMLDivElement>('.ln-artifact-reader')!
    const guest = frame()
    const show = vi.fn(), hide = vi.fn()
    Object.defineProperties(host, {
      requestFullscreen: { value: vi.fn().mockRejectedValue(new Error('denied')) },
      showPopover: { value: show }, hidePopover: { value: hide }
    })
    await act(async () => { button('全屏查看').click() })
    expect(show).toHaveBeenCalledTimes(1)
    expect(host.getAttribute('popover')).toBe('manual')
    await act(async () => { button('退出全屏').click() })
    expect(hide).toHaveBeenCalledTimes(1)
    expect(host.hasAttribute('popover')).toBe(false)
    expect(frame()).toBe(guest)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('falls back without waiting for a fullscreenerror if both presentation requests fail', async () => {
    const { onClose } = await mount('out/report.html', { status: 'ready', text: PAGE })
    const host = query<HTMLDivElement>('.ln-artifact-reader')!
    const guest = frame()
    Object.defineProperties(host, {
      requestFullscreen: { value: vi.fn().mockRejectedValue(new Error('denied')) },
      showPopover: { value: () => { throw new Error('unavailable') } }
    })
    await act(async () => { button('全屏查看').click() })
    expect(host.dataset.full).toBeUndefined()
    expect(host.dataset.expanded).toBe('true')
    expect(host.hasAttribute('popover')).toBe(false)
    expect(host.querySelector('[role="status"]')?.textContent).toContain('无法进入全屏')
    expect(frame()).toBe(guest)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('falls back to the focus layout when the browser cannot lift the reader at all', async () => {
    const { onClose } = await mount('out/report.html', { status: 'ready', text: PAGE })
    const host = query<HTMLDivElement>('.ln-artifact-reader')!
    const guest = frame()
    Object.defineProperties(host, { requestFullscreen: { value: undefined }, showPopover: { value: undefined } })
    await act(async () => { button('全屏查看').click() })
    expect(host.dataset.full).toBeUndefined()
    expect(host.dataset.expanded).toBe('true')
    expect(host.querySelector('[role="status"]')?.textContent).toContain('无法进入全屏')
    await escape()
    expect(host.dataset.expanded).toBeUndefined()
    expect(frame()).toBe(guest)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('cancels an annotation before collapsing focus or closing the dialog', async () => {
    const { onClose } = await mount('chart.png', {
      status: 'media', media: { mediaType: 'image/png', kind: 'image', bytes: new Uint8Array([1]) }
    }, 'file1', { onQuote: vi.fn(), candidate: candidateOf('c1', ['file1']) })
    await act(async () => { button('展开面板').click() })
    await act(async () => { annotateButton()!.click() })
    await placePin(annotationOverlay()!)
    expect(annotationEditor()).not.toBeNull()
    await escape()
    expect(annotationOverlay()).toBeNull()
    expect(document.activeElement).toBe(annotateButton())
    expect(button('还原面板')).not.toBeNull()
    await escape()
    expect(button('展开面板')).not.toBeNull()
    expect(onClose).not.toHaveBeenCalled()
    await escape()
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

describe('the current-workspace entry is the only route to a live or multi-file page', () => {
  it('hands the artifact modal back only after a real open, with the authorized reference', async () => {
    const open = vi.fn(async () => ({ kind: 'preview', tabId: 'file-preview-1' }))
    hoisted.filePreview = { open }
    const { onClose } = await mount('out/report.html', { status: 'ready', text: PAGE })
    expect(document.body.textContent).toContain(WORKSPACE_NOTE)
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => { workspaceEntry()!.click() })
    await act(async () => {})
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith({ kind: 'camp_workspace', threadId: 'th', rawReference: 'out/report.html' })
    // 预览面站在浮层后面：打开成功后必须交还浮层，否则遮罩与焦点陷阱把预览挡住。
    expect(onClose).toHaveBeenCalledTimes(1)
    // 归档的视觉预览仍在，入口是并列的第二个读入口，不替换它。
    expect(frame()).not.toBeNull()
  })

  it('treats an external system open as a real open too', async () => {
    const open = vi.fn(async () => ({ kind: 'system' }))
    hoisted.filePreview = { open }
    const { onClose } = await mount('out/report.html', { status: 'ready', text: PAGE })
    await act(async () => { workspaceEntry()!.click() })
    await act(async () => {})
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('keeps the modal open and shows the failure instead of pretending the file opened', async () => {
    const open = vi.fn(async () => ({
      kind: 'error', error: { code: 'file_not_found', message: '这个文件已经不在工作区。', retryable: false }
    }))
    hoisted.filePreview = { open }
    const { onClose } = await mount('out/report.html', { status: 'ready', text: PAGE })
    await act(async () => { workspaceEntry()!.click() })
    await act(async () => {})
    expect(onClose).not.toHaveBeenCalled()
    expect(query('[role="alert"]')?.textContent).toContain('这个文件已经不在工作区。')
  })

  it('opens the same entry for a page whose archived copy is over the preview ceiling', async () => {
    const open = vi.fn(async () => ({ kind: 'preview', tabId: 'file-preview-2' }))
    hoisted.filePreview = { open }
    const { onClose } = await mount('out/huge.html', { status: 'unavailable', reason: 'too_large' })
    expect(frame()).toBeNull()
    expect(document.body.textContent).toContain(TOO_LARGE_NOTE)
    expect(document.body.textContent).toContain(WORKSPACE_NOTE)
    await act(async () => { workspaceEntry()!.click() })
    await act(async () => {})
    expect(open).toHaveBeenCalledWith({ kind: 'camp_workspace', threadId: 'th', rawReference: 'out/huge.html' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('draws no inert entry when the file preview context is absent', async () => {
    await mount('out/huge.html', { status: 'unavailable', reason: 'too_large' })
    // 没有上下文就只有原本的 too_large 提示，绝不放一个点不动的按钮。
    expect(workspaceEntry()).toBeNull()
    expect(document.body.textContent).toContain(TOO_LARGE_NOTE)
    expect(document.body.textContent).not.toContain(WORKSPACE_NOTE)
  })
})

describe('other kinds keep their own reading view', () => {
  it('routes markdown through AgentMarkdown with a single ln-markdown wrapper', async () => {
    await mount('out/report.md', { status: 'ready', text: '# 报表\n\n正文' })
    expect(query('[data-testid="artifact-html-switch"]')).toBeNull()
    expect(frame()).toBeNull()
    expect(document.body.textContent).toContain('正文')
    // 对话侧同一个渲染链（Markdown/Mermaid/KaTeX/OpenUI 一条链），且不再套第二层 ln-markdown。
    const wrappers = document.body.querySelectorAll('.ln-markdown')
    expect(wrappers).toHaveLength(1)
    expect(wrappers[0].hasAttribute('data-agent-markdown')).toBe(true)
  })

  it('keeps binary and unreadable states exactly as they were', async () => {
    await mount('out/unknown.bin', { status: 'unavailable', reason: 'binary' })
    expect(query('[data-testid="artifact-html-switch"]')).toBeNull()
    expect(frame()).toBeNull()
    expect(workspaceEntry()).toBeNull()
    expect(query('[data-reason="binary"]')).not.toBeNull()
  })
})

describe('artifact annotation is limited to real static images and quotes only on explicit confirmation', () => {
  it('keeps the HTML preview sandboxed and never offers region annotation on it', async () => {
    const onQuote = vi.fn()
    const c1 = candidateOf('c1', ['file1'])
    const { onClose } = await mount('out/report.html', { status: 'ready', text: PAGE }, 'file1', {
      onQuote, candidate: c1, candidates: [c1]
    })
    expect(annotateButton()).toBeNull()
    const element = frame()!
    expect(element.getAttribute('sandbox')).toBe('allow-scripts')
    expect(element.getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(element.getAttribute('srcdoc')).toBe(artifactHtmlFrameDocument(PAGE))
    expect(annotationOverlay()).toBeNull()
    await act(async () => { sourceButton()!.click() })
    expect(frame()).toBeNull()
    expect(query<HTMLPreElement>('pre[data-html-view="source"]')?.textContent).toBe(PAGE)
    await act(async () => { visualButton()!.click() })
    expect(frame()?.getAttribute('srcdoc')).toBe(artifactHtmlFrameDocument(PAGE))
    expect(annotationOverlay()).toBeNull()
    expect(onQuote).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('annotates a static image preview from an outer overlay and keeps the lightbox closed', async () => {
    const onQuote = vi.fn()
    const c1 = candidateOf('c1', ['file1'])
    const { onClose } = await mount('out/chart.png', {
      status: 'media', media: { mediaType: 'image/png', kind: 'image', bytes: new Uint8Array([1, 2, 3]) }
    }, 'file1', { onQuote, candidate: c1, candidates: [c1] })
    await act(async () => {})
    expect(annotateButton()).not.toBeNull()
    await act(async () => { annotateButton()!.click() })
    const overlay = annotationOverlay()!
    expect(overlay).not.toBeNull()
    expect(frame()).toBeNull()
    expect(query('.ln-artifact-lightbox')).toBeNull()
    const image = overlay.parentElement?.querySelector<HTMLImageElement>('img.ln-artifact-image')
    if (image) {
      Object.defineProperty(image, 'complete', { configurable: true, get: () => false })
      Object.defineProperty(image, 'naturalWidth', { configurable: true, get: () => 0 })
      Object.defineProperty(image, 'naturalHeight', { configurable: true, get: () => 0 })
    }
    await act(async () => { overlay.dispatchEvent(pointerEvent('pointerdown', { clientX: 50, clientY: 25 })) })
    expect(annotationHint()?.textContent).toContain('预览尚未就绪。')
    expect(annotationEditor()).toBeNull()
    await placePin(overlay, 50, 25)
    expect(query('.ln-artifact-lightbox')).toBeNull()
    expect(annotationEditor()).not.toBeNull()
    await typeComment('图钉位置要改')
    await act(async () => { annotationConfirm()!.click() })
    expect(onQuote).toHaveBeenCalledTimes(1)
    expect(onQuote).toHaveBeenCalledWith({
      artifactId: 'file1', version: 1, kind: 'element', text: '图钉位置要改',
      selector: 'point:25,25', file: 'out/chart.png', anchor: { x: 25, y: 25 }
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(hoisted.client.request).not.toHaveBeenCalled()
  })

  it('offers no annotation entry for markdown or video even with a version and onQuote', async () => {
    const c1 = candidateOf('c1', ['file1'])
    await mount('out/report.md', { status: 'ready', text: '# 报表' }, 'file1', { onQuote: vi.fn(), candidate: c1, candidates: [c1] })
    expect(annotateButton()).toBeNull()
  })

  it('offers no annotation entry for video even with a version and onQuote', async () => {
    const c1 = candidateOf('c1', ['file1'])
    await mount('out/clip.mp4', {
      status: 'media', media: { mediaType: 'video/mp4', kind: 'video', bytes: new Uint8Array([1, 2, 3]) }
    }, 'file1', { onQuote: vi.fn(), candidate: c1, candidates: [c1] })
    expect(annotateButton()).toBeNull()
  })

  it('draws no annotation button without a real version or without onQuote', async () => {
    await mount('out/chart.png', {
      status: 'media', media: { mediaType: 'image/png', kind: 'image', bytes: new Uint8Array([1, 2, 3]) }
    }, 'file1', { onQuote: vi.fn() })
    await act(async () => {})
    expect(annotateButton()).toBeNull()
  })

  it('draws no annotation button when the caller cannot receive a quote', async () => {
    const c1 = candidateOf('c1', ['file1'])
    await mount('out/chart.png', {
      status: 'media', media: { mediaType: 'image/png', kind: 'image', bytes: new Uint8Array([1, 2, 3]) }
    }, 'file1', { candidate: c1, candidates: [c1] })
    await act(async () => {})
    expect(annotateButton()).toBeNull()
  })

  it('clears annotation mode when the candidate version changes and quotes the new version', async () => {
    const onQuote = vi.fn()
    const c1 = candidateOf('c1', ['file1'], null, '2026-11-13T00:00:00Z')
    const c2 = candidateOf('c2', ['file1'], 'c1', '2026-11-14T00:00:00Z')
    const state: ArtifactPreviewState = {
      status: 'media', media: { mediaType: 'image/png', kind: 'image', bytes: new Uint8Array([1, 2, 3]) }
    }
    const { root, selection } = await mount('out/chart.png', state, 'file1', {
      onQuote, candidate: c1, candidates: [c1]
    })
    await act(async () => {})
    await act(async () => { annotateButton()!.click() })
    await placePin(annotationOverlay()!)
    expect(annotationEditor()).not.toBeNull()
    await act(async () => {
      root.render(createElement(ArtifactView, {
        selection: { artifact: selection.artifact, candidate: c2, bundle: bundleOf(selection.artifact, [c1, c2]) },
        onClose: () => {}, onRefresh: async () => {}, onQuote
      }))
    })
    await act(async () => {})
    await act(async () => {})
    await act(async () => {})
    expect(annotationOverlay()).toBeNull()
    expect(annotationEditor()).toBeNull()
    expect(onQuote).not.toHaveBeenCalled()

    await act(async () => { annotateButton()!.click() })
    await placePin(annotationOverlay()!)
    await typeComment('第二版要改这里')
    await act(async () => { annotationConfirm()!.click() })
    expect(onQuote).toHaveBeenCalledWith({
      artifactId: 'file1', version: 2, kind: 'element', text: '第二版要改这里',
      selector: 'point:50,50', file: 'out/chart.png', anchor: { x: 50, y: 50 }
    })
  })

  it('invalidates a late V1 response and old draft when the same artifact id moves to a new SHA and version', async () => {
    const onQuote = vi.fn()
    const pending: Array<(state: ArtifactPreviewState) => void> = []
    hoisted.readArtifactPreview.mockImplementation(() => new Promise(resolve => { pending.push(resolve) }))
    const c1 = candidateOf('c1', ['file1'], null, '2026-11-13T00:00:00Z')
    const c2 = candidateOf('c2', ['file1'], 'c1', '2026-11-14T00:00:00Z')
    const v1 = artifact('out/chart.png', 'file1')
    const v2 = { ...v1, sha256: 'b'.repeat(64) }
    const media = (byte: number): ArtifactPreviewState => ({
      status: 'media', media: { mediaType: 'image/png', kind: 'image', bytes: new Uint8Array([byte]) }
    })
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    roots.push(root)
    await act(async () => {
      root.render(createElement(ArtifactView, {
        selection: { artifact: v1, candidate: c1, bundle: bundleOf(v1, [c1]) },
        onClose: () => {}, onRefresh: async () => {}, onQuote
      }))
    })
    await act(async () => {})
    expect(pending).toHaveLength(1)
    await act(async () => {
      root.render(createElement(ArtifactView, {
        selection: { artifact: v2, candidate: c2, bundle: bundleOf(v2, [c1, c2]) },
        onClose: () => {}, onRefresh: async () => {}, onQuote
      }))
    })
    await act(async () => {})
    expect(pending).toHaveLength(2)
    await act(async () => { pending[1](media(2)) })
    await act(async () => {})
    expect(query<HTMLImageElement>('img.ln-artifact-image')?.getAttribute('src')).toBe('blob:artifact-preview')
    await act(async () => { pending[0](media(1)) })
    await act(async () => {})
    expect(query<HTMLImageElement>('img.ln-artifact-image')?.getAttribute('src')).toBe('blob:artifact-preview')
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
    expect(annotateButton()).not.toBeNull()
    await act(async () => { annotateButton()!.click() })
    await placePin(annotationOverlay()!)
    await typeComment('V2 批注')
    await act(async () => { annotationConfirm()!.click() })
    expect(onQuote).toHaveBeenCalledTimes(1)
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({
      artifactId: 'file1', version: 2, selector: 'point:50,50', file: 'out/chart.png'
    }))
  })
})

describe('HTML source view quotes the exact visible selection from its real Range', () => {
  const REPEATED = '<p>同一段</p>\n<script>const label = "同一段";</script>'
  const quoteButton = (): HTMLButtonElement | null =>
    query<HTMLButtonElement>('button[aria-label="引用所选文字"]')
  const selectSource = async (start: number, end: number): Promise<void> => {
    const pre = query<HTMLPreElement>('pre[data-html-view="source"]')!
    const text = pre.firstChild as Text
    const range = document.createRange()
    range.setStart(text, start)
    range.setEnd(text, end)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    await act(async () => { document.dispatchEvent(new Event('selectionchange')) })
  }
  afterEach(() => { window.getSelection()?.removeAllRanges() })

  it('quotes the second duplicate occurrence with UTF-16 offsets and line/column', async () => {
    const onQuote = vi.fn()
    const c1 = candidateOf('c1', ['file1'])
    const { onClose } = await mount('out/report.html', { status: 'ready', text: REPEATED }, 'file1', {
      onQuote, candidate: c1, candidates: [c1]
    })
    await act(async () => { sourceButton()!.click() })
    expect(annotateButton()).toBeNull()
    const first = REPEATED.indexOf('同一段')
    const second = REPEATED.lastIndexOf('同一段')
    expect(second).toBeGreaterThan(first)
    await selectSource(second, second + 3)
    expect(quoteButton()).not.toBeNull()
    await act(async () => { quoteButton()!.click() })
    expect(onQuote).toHaveBeenCalledTimes(1)
    expect(onQuote).toHaveBeenCalledWith({
      artifactId: 'file1', version: 1, kind: 'text', text: '同一段', file: 'out/report.html',
      sourceRange: { start: second, end: second + 3, startLine: 2, startColumn: 24, endLine: 2, endColumn: 27 }
    })
    // 只放到现有引用草稿的回调，不发送、不关浮层。
    expect(onClose).not.toHaveBeenCalled()
    expect(hoisted.client.request).not.toHaveBeenCalled()
    // 引用的原文切片就是第二次出现，不是第一次。
    expect(REPEATED.slice(second, second + 3)).toBe('同一段')
    expect(quoteButton()).toBeNull()
  })

  it('drops the stale selection on visual switch and version change, then quotes the new version only after reselecting', async () => {
    const onQuote = vi.fn()
    const c1 = candidateOf('c1', ['file1'], null, '2026-11-13T00:00:00Z')
    const c2 = candidateOf('c2', ['file1'], 'c1', '2026-11-14T00:00:00Z')
    const { root, selection } = await mount('out/report.html', { status: 'ready', text: REPEATED }, 'file1', {
      onQuote, candidate: c1, candidates: [c1]
    })
    await act(async () => { sourceButton()!.click() })
    const second = REPEATED.lastIndexOf('同一段')
    await selectSource(second, second + 3)
    expect(quoteButton()).not.toBeNull()
    // 切回视觉预览后选文引用入口消失；即使旧 Range 还指向已卸载的节点也不能引用。
    await act(async () => { visualButton()!.click() })
    expect(quoteButton()).toBeNull()
    expect(frame()).not.toBeNull()
    await act(async () => { sourceButton()!.click() })
    await act(async () => { root.render(createElement(ArtifactView, {
      selection: { artifact: selection.artifact, candidate: c2, bundle: bundleOf(selection.artifact, [c1, c2]) },
      onClose: () => {}, onRefresh: async () => {}, onQuote
    })) })
    await act(async () => {})
    expect(quoteButton()).toBeNull()
    await act(async () => { sourceButton()!.click() })
    await act(async () => {})
    // 不重新选文时没有任何可点的引用按钮。
    expect(quoteButton()).toBeNull()
    await selectSource(second, second + 3)
    await act(async () => { quoteButton()!.click() })
    expect(onQuote).toHaveBeenCalledTimes(1)
    expect(onQuote).toHaveBeenCalledWith(expect.objectContaining({
      artifactId: 'file1', version: 2, file: 'out/report.html', sourceRange: expect.objectContaining({ start: second, end: second + 3 })
    }))
  })

  it('waits for the late preview before showing the source and never quotes from visual mode', async () => {
    const onQuote = vi.fn()
    const c1 = candidateOf('c1', ['file1'])
    const pending: Array<(state: ArtifactPreviewState) => void> = []
    hoisted.readArtifactPreview.mockImplementationOnce(() => new Promise(resolve => { pending.push(resolve) }))
    const entry = artifact('out/report.html', 'file1')
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    roots.push(root)
    await act(async () => {
      root.render(createElement(ArtifactView, {
        selection: { artifact: entry, candidate: c1, bundle: bundleOf(entry, [c1]) },
        onClose: () => {}, onRefresh: async () => {}, onQuote
      }))
    })
    expect(sourceButton()).toBeNull()
    expect(quoteButton()).toBeNull()
    await act(async () => { pending[0]({ status: 'ready', text: REPEATED }) })
    await act(async () => {})
    // 迟到回执落定后默认仍是视觉预览，不会直接暴露源码引用。
    const visualFrame = frame()
    expect(visualFrame).not.toBeNull()
    expect(visualFrame!.getAttribute('sandbox')).toBe('allow-scripts')
    expect(quoteButton()).toBeNull()
    await act(async () => { sourceButton()!.click() })
    const second = REPEATED.lastIndexOf('同一段')
    await selectSource(second, second + 3)
    expect(quoteButton()).not.toBeNull()
    expect(frame()).toBeNull()
    expect(document.body.innerHTML).not.toContain('allow-same-origin')
    expect(onQuote).not.toHaveBeenCalled()
  })

  it('shows the source line and selected words in the existing quote chip and line', async () => {
    const { ArtifactQuoteChip, ArtifactQuoteLine } = await import('./ArtifactQuote')
    const { htmlSourceQuote } = await import('./artifact-quote')
    const second = REPEATED.lastIndexOf('同一段')
    const quote = htmlSourceQuote({
      artifactId: 'file1', version: 1, file: 'out/report.html', sourceText: REPEATED,
      start: second, end: second + 3, text: '同一段'
    })!
    const chip = renderToStaticMarkup(createElement(ArtifactQuoteChip, { quote, onRemove: () => {} }))
    expect(chip).toContain('data-slot="artifact-quote-chip"')
    expect(chip).toContain('源码 2:24')
    expect(chip).toContain('同一段')
    expect(chip).toContain('成果 v1')
    const line = renderToStaticMarkup(createElement(ArtifactQuoteLine, { quote }))
    expect(line).toContain('源码 2:24')
    expect(line).toContain('同一段')
    // 未传 onOpen 的旧调用方不画回看按钮。
    expect(line).not.toContain('回看原文')
    const replay = vi.fn()
    const openable = renderToStaticMarkup(createElement(ArtifactQuoteLine, { quote, onOpen: replay }))
    expect(openable).toContain('aria-label="回看原文"')
    expect(openable).toContain('回看')
    // 没有源码位置的旧文本引用即使误传 onOpen 也不出现回看入口。
    const legacy = renderToStaticMarkup(createElement(ArtifactQuoteLine, { quote: { ...quote, sourceRange: undefined }, onOpen: replay }))
    expect(legacy).not.toContain('回看原文')
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    roots.push(root)
    await act(async () => { root.render(createElement(ArtifactQuoteLine, { quote, onOpen: replay })) })
    await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="回看原文"]')!.click() })
    expect(replay).toHaveBeenCalledTimes(1)
  })

  it('quotes a unique explicit id element and replays it to the current source selection on open', async () => {
    const { htmlSourceQuote, locateArtifactElementQuote } = await import('./artifact-quote')
    const html = '<main>\n<section id="hero"><p>标题说明</p></section>\n</main>'
    const start = html.indexOf('标题说明')
    const c1 = candidateOf('c1', ['file1'])
    const onQuote = vi.fn()
    const { root, selection } = await mount('out/report.html', { status: 'ready', text: html }, 'file1', { onQuote, candidate: c1, candidates: [c1] })
    await act(async () => { sourceButton()!.click() })
    await selectSource(start, start + 4)
    await act(async () => { quoteButton()!.click() })
    expect(onQuote).toHaveBeenCalledTimes(1)
    const quote = onQuote.mock.calls[0][0] as ArtifactQuote
    expect(quote).toMatchObject({ kind: 'text', text: '标题说明', selector: '#hero', file: 'out/report.html' })
    expect(locateArtifactElementQuote(quote, { artifactId: 'file1', version: 1, file: 'out/report.html', sourceText: html })?.id).toBe('hero')
    // 回看：先回到视觉默认态，再带入同一引用，自动进源码态、选中原文并标记命中的元素锚点。
    await act(async () => { visualButton()!.click() })
    expect(frame()).not.toBeNull()
    await act(async () => {
      root.render(createElement(ArtifactView, {
        selection, onClose: () => {}, onRefresh: async () => {}, onQuote, focusQuote: quote
      }))
    })
    await act(async () => {})
    await act(async () => {})
    const pre = query<HTMLPreElement>('pre[data-html-view="source"]')
    expect(frame()).toBeNull()
    expect(pre?.textContent).toBe(html)
    expect(pre?.getAttribute('data-html-element-anchor')).toBe('#hero')
    expect(window.getSelection()?.toString()).toBe('标题说明')
    expect(window.getSelection()?.getRangeAt(0).startOffset).toBe(start)
    expect(onQuote).toHaveBeenCalledTimes(1)
    // 仅仅重新展示并选中原文，不触发任何引用写出或网络请求。
    expect(hoisted.client.request).not.toHaveBeenCalled()
    expect(htmlSourceQuote({ artifactId: 'file1', version: 1, file: 'out/report.html', sourceText: html, start, end: start + 4, text: '标题说明' })?.selector).toBe('#hero')
  })

  it('keeps the user’s selection and view when the dock expands with an equivalent quote', async () => {
    const { htmlSourceQuote } = await import('./artifact-quote')
    const html = '<p id="first">同一段</p>\n<p id="second">同一段</p>'
    const first = html.indexOf('同一段')
    const second = html.lastIndexOf('同一段')
    const quote = htmlSourceQuote({ artifactId: 'file1', version: 1, file: 'out/report.html', sourceText: html, start: first, end: first + 3, text: '同一段' })!
    const entry = artifact('out/report.html')
    const candidate = candidateOf('c1', ['file1'])
    const selection = { artifact: entry, candidate, bundle: bundleOf(entry, [candidate]) }
    const onQuote = vi.fn()
    const onExpand = vi.fn()
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    roots.push(root)
    hoisted.readArtifactPreview.mockResolvedValue({ status: 'ready', text: html })
    const renderDock = async (expanded: boolean, focusQuote: ArtifactQuote | null) => {
      await act(async () => {
        root.render(<ArtifactView selection={selection} onQuote={onQuote} focusQuote={focusQuote}
          dock={{ expanded, onExpand, onBack: vi.fn(), returnOnEscape: false }} onClose={vi.fn()} onRefresh={async () => {}}/>)
      })
    }
    await renderDock(false, { ...quote, text: '另一段' })
    expect(frame()).not.toBeNull()
    await renderDock(false, quote)
    expect(window.getSelection()?.getRangeAt(0).startOffset).toBe(first)
    expect(query('[data-html-element-anchor="#first"]')).not.toBeNull()
    await selectSource(second, second + 3)
    expect(query('[data-html-element-anchor]')).toBeNull()
    await act(async () => { query<HTMLButtonElement>('button[aria-label="展开面板"]')!.click() })
    expect(onExpand).toHaveBeenCalledTimes(1)
    await renderDock(true, { ...quote })
    expect(window.getSelection()?.getRangeAt(0).startOffset).toBe(second)
    await act(async () => { quoteButton()!.click() })
    expect(onQuote).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selector: '#second', sourceRange: expect.objectContaining({ start: second }) }))
    await act(async () => { visualButton()!.click() })
    await renderDock(false, { ...quote })
    expect(frame()).not.toBeNull()
    await renderDock(false, null)
    await renderDock(false, quote)
    expect(window.getSelection()?.getRangeAt(0).startOffset).toBe(first)
    expect(hoisted.readArtifactPreview).toHaveBeenCalledTimes(1)
  })

  it('falls back to the original source range when a stored element anchor is ambiguous', async () => {
    const { htmlSourceQuote } = await import('./artifact-quote')
    const html = '<main>\n<section id="hero"><p>标题说明</p></section>\n<section id="hero"><p>重复</p></section>\n</main>'
    const start = html.indexOf('标题说明')
    const fallback = htmlSourceQuote({ artifactId: 'file1', version: 1, file: 'out/report.html', sourceText: html, start, end: start + 4, text: '标题说明' })!
    expect(fallback.selector).toBeUndefined()
    // 模拟旧存档里写死的 selector：当前原文 id 重复时不得使用元素锚点，但仍选中原选文。
    const stored: ArtifactQuote = { ...fallback, selector: '#hero' }
    const c1 = candidateOf('c1', ['file1'])
    await mount('out/report.html', { status: 'ready', text: html }, 'file1', { candidate: c1, focusQuote: stored })
    const pre = query<HTMLPreElement>('pre[data-html-view="source"]')
    expect(pre?.textContent).toBe(html)
    expect(pre?.getAttribute('data-html-element-anchor')).toBeNull()
    expect(window.getSelection()?.toString()).toBe('标题说明')
    expect(window.getSelection()?.getRangeAt(0).startOffset).toBe(start)
  })

  it('does not replay a quote from another version or auto-open source for an ineligible quote', async () => {
    const { htmlSourceQuote } = await import('./artifact-quote')
    const html = '<main>\n<section id="hero"><p>标题说明</p></section>\n</main>'
    const start = html.indexOf('标题说明')
    const old = htmlSourceQuote({ artifactId: 'file1', version: 1, file: 'out/report.html', sourceText: html, start, end: start + 4, text: '标题说明' })!
    const c1 = candidateOf('c1', ['file1'], null, '2026-11-13T00:00:00Z')
    const c2 = candidateOf('c2', ['file1'], 'c1', '2026-11-14T00:00:00Z')
    await mount('out/report.html', { status: 'ready', text: html }, 'file1', { candidate: c2, candidates: [c1, c2], focusQuote: old })
    expect(frame()).not.toBeNull()
    expect(query('pre[data-html-view="source"]')).toBeNull()
    expect(query('[data-html-element-anchor]')).toBeNull()
    expect(window.getSelection()?.toString() ?? '').toBe('')
  })
})
