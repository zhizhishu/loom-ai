// @vitest-environment happy-dom
import { act, useState, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QuickCapture } from './QuickCapture'
import { CAPTURE_FILE_NAME } from './quick-capture'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const cleanups: Array<() => void> = []
const mounted: Array<{ root: Root; host: HTMLElement; live: boolean }> = []
const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

afterEach(async () => {
  for (const entry of mounted.splice(0)) {
    if (entry.live) {
      entry.live = false
      await act(async () => { entry.root.unmount() })
    }
    entry.host.remove()
  }
  while (cleanups.length) cleanups.pop()!()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

function stubMediaDevices(value: unknown): void {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value })
  cleanups.push(() => {
    if (originalMediaDevices) Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
    else delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices
  })
}

function stubObjectUrls() {
  let sequence = 0
  const created: Array<{ url: string; confirmedThumbnail: boolean }> = []
  const create = vi.fn((object: Blob | MediaSource) => {
    const url = `blob:quick-capture-object-${++sequence}`
    created.push({ url, confirmedThumbnail: object instanceof File })
    return url
  })
  const revoke = vi.fn()
  const createDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  const revokeDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: create })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revoke })
  cleanups.push(() => {
    if (createDescriptor) Object.defineProperty(URL, 'createObjectURL', createDescriptor)
    else delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL
    if (revokeDescriptor) Object.defineProperty(URL, 'revokeObjectURL', revokeDescriptor)
    else delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL
  })
  return {
    create,
    revoke,
    previews: () => created.filter(entry => !entry.confirmedThumbnail).map(entry => entry.url),
    thumbnails: () => created.filter(entry => entry.confirmedThumbnail).map(entry => entry.url)
  }
}

function stubDom(options: { toBlob?: (call: number) => Blob | null; videoWidth?: number; videoHeight?: number } = {}) {
  const drawImage = vi.fn()
  const context = {
    imageSmoothingEnabled: false,
    imageSmoothingQuality: 'low',
    drawImage
  } as unknown as CanvasRenderingContext2D
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockImplementation(() => context as unknown as CanvasRenderingContext2D)
  const originalToBlob = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'toBlob')
  let calls = 0
  Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
    configurable: true,
    writable: true,
    value: (callback: BlobCallback) => {
      calls++
      callback(options.toBlob ? options.toBlob(calls) : new Blob(['png'], { type: 'image/png' }))
    }
  })
  const video = document.createElement('video')
  Object.defineProperty(video, 'readyState', { configurable: true, value: 2 })
  Object.defineProperty(video, 'videoWidth', { configurable: true, value: options.videoWidth ?? 400 })
  Object.defineProperty(video, 'videoHeight', { configurable: true, value: options.videoHeight ?? 300 })
  Object.defineProperty(video, 'srcObject', { configurable: true, writable: true, value: null })
  const pause = vi.fn()
  const play = vi.fn(() => Promise.resolve())
  const originalRemove = video.remove.bind(video)
  const remove = vi.fn(() => { originalRemove() })
  video.pause = pause
  video.play = play
  video.remove = remove
  const created: HTMLCanvasElement[] = []
  const originalCreateElement = document.createElement.bind(document)
  const createElement = vi.spyOn(document, 'createElement').mockImplementation(((tag: string, opts?: ElementCreationOptions) => {
    if (tag === 'video') return video
    const element = originalCreateElement(tag, opts)
    if (tag === 'canvas') created.push(element as HTMLCanvasElement)
    return element
  }) as typeof document.createElement)
  cleanups.push(() => {
    getContext.mockRestore()
    createElement.mockRestore()
    if (originalToBlob) Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', originalToBlob)
    else delete (HTMLCanvasElement.prototype as unknown as { toBlob?: unknown }).toBlob
  })
  return { drawImage, context, created, video, pause, remove }
}

function fakeStream(options: { audio?: boolean } = {}) {
  const stop = vi.fn()
  const track = { stop, readyState: 'live' }
  const audioStop = vi.fn()
  const audioTracks = options.audio ? [{ stop: audioStop }] : []
  const stream = {
    getVideoTracks: () => [track],
    getAudioTracks: () => audioTracks,
    getTracks: () => [track, ...audioTracks]
  } as unknown as MediaStream
  return { stream, stop, audioStop }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function mount(node: ReactElement) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const entry = { root, host, live: true }
  mounted.push(entry)
  await act(async () => { root.render(node) })
  return {
    host,
    root,
    async unmount() {
      if (!entry.live) return
      entry.live = false
      await act(async () => { root.unmount() })
      host.remove()
    }
  }
}

function Harness({ disabled = false, initialFile = null, scope, onFile }: {
  disabled?: boolean
  initialFile?: File | null
  scope?: unknown
  onFile?: (file: File | null) => void
}) {
  const [file, setFile] = useState<File | null>(initialFile)
  return <QuickCapture file={file} disabled={disabled} scope={scope} onFile={next => {
    onFile?.(next)
    setFile(next)
  }}/>
}

const startButton = () => document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-start"]')
const confirmButton = () => document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-confirm"]')
const previewSvg = () => document.querySelector<SVGSVGElement>('[data-testid="quick-capture-preview"]')
const selectionRect = () => document.querySelector<SVGRectElement>('[data-testid="quick-capture-selection"]')

async function startCapture() {
  const button = startButton()
  expect(button).not.toBeNull()
  await act(async () => {
    button!.click()
    await tick()
  })
}

function setSvgBounds(svg: SVGSVGElement, width = 400, height = 300) {
  svg.getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    width,
    height,
    toJSON: () => ({})
  }) as DOMRect
}

async function dispatchPointer(
  target: Element,
  type: string,
  init: { pointerId?: number; clientX?: number; clientY?: number; pointerType?: string } = {}
) {
  let event!: PointerEvent
  await act(async () => {
    event = new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: init.pointerId ?? 1,
      pointerType: init.pointerType ?? 'mouse',
      button: 0,
      clientX: init.clientX ?? 0,
      clientY: init.clientY ?? 0
    })
    target.dispatchEvent(event)
  })
  return event
}

async function pressKey(target: Element, key: string, init: KeyboardEventInit = {}) {
  let event!: KeyboardEvent
  await act(async () => {
    event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
    target.dispatchEvent(event)
  })
  return event
}

function setupCaptureEnvironment(options: { toBlob?: (call: number) => Blob | null; audio?: boolean } = {}) {
  const { stream, stop, audioStop } = fakeStream(options)
  const getDisplayMedia = vi.fn(async () => stream)
  stubMediaDevices({ getDisplayMedia })
  const dom = stubDom({ toBlob: options.toBlob })
  const urls = stubObjectUrls()
  return { stream, stop, audioStop, getDisplayMedia, dom, urls }
}

describe('QuickCapture capability and permission boundaries', () => {
  it('hides the action when getDisplayMedia is unavailable and shows only a read-only hint', async () => {
    stubMediaDevices({})
    await mount(<QuickCapture file={null} onFile={() => {}}/>)
    expect(startButton()).toBeNull()
    expect(document.querySelectorAll('button')).toHaveLength(0)
    expect(document.querySelector('[data-testid="quick-capture-unsupported"]')?.textContent)
      .toContain('当前环境不支持屏幕框选')
  })

  it('shows a friendly read-only notice for denied permission without leaking the raw error', async () => {
    const getDisplayMedia = vi.fn(async () => {
      throw Object.assign(new Error('raw secret denial'), { name: 'NotAllowedError' })
    })
    stubMediaDevices({ getDisplayMedia })
    const onFile = vi.fn()
    await mount(<QuickCapture file={null} onFile={onFile}/>)
    await startCapture()
    const alert = document.querySelector('[role="alert"]')?.textContent ?? ''
    expect(alert).toContain('未获得屏幕录制权限')
    expect(alert).not.toContain('raw secret')
    expect(previewSvg()).toBeNull()
    expect(onFile).not.toHaveBeenCalled()
    expect(startButton()?.disabled).toBe(false)
    expect(startButton()?.textContent).toContain('框选屏幕')
  })

  it('shows a neutral notice when the system picker is dismissed', async () => {
    const getDisplayMedia = vi.fn(async () => {
      throw Object.assign(new Error('raw cancel'), { name: 'AbortError' })
    })
    stubMediaDevices({ getDisplayMedia })
    await mount(<QuickCapture file={null} onFile={() => {}}/>)
    await startCapture()
    const status = document.querySelector('[role="status"]')?.textContent ?? ''
    expect(status).toContain('已取消屏幕选择')
    expect(status).not.toContain('raw cancel')
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('refuses an audio-bearing stream even though video-only was requested, stops all tracks and shows a friendly notice', async () => {
    const audioSetup = setupCaptureEnvironment({ audio: true })
    const onFile = vi.fn()
    await mount(<QuickCapture file={null} onFile={onFile}/>)
    await startCapture()
    expect(audioSetup.getDisplayMedia).toHaveBeenCalledExactlyOnceWith({ video: true, audio: false })
    expect(audioSetup.stop).toHaveBeenCalledTimes(1)
    expect(audioSetup.audioStop).toHaveBeenCalledTimes(1)
    expect(previewSvg()).toBeNull()
    expect(onFile).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('未能获取只含画面的屏幕流')
  })

  it('stops every track and shows a friendly notice when the picked stream yields no usable frame', async () => {
    const { stream, stop } = fakeStream()
    const getDisplayMedia = vi.fn(async () => stream)
    stubMediaDevices({ getDisplayMedia })
    const dom = stubDom({ videoWidth: 0, videoHeight: 0 })
    const onFile = vi.fn()
    await mount(<QuickCapture file={null} onFile={onFile}/>)
    await startCapture()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(dom.remove).toHaveBeenCalledTimes(1)
    expect(previewSvg()).toBeNull()
    expect(onFile).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('截取屏幕画面失败')
  })
})

describe('QuickCapture single-frame handoff and release', () => {
  it('requests video-only, stops the stream immediately, keeps the frame private until confirm, then hands off a PNG and supports undo', async () => {
    const { stop, getDisplayMedia, dom, urls } = setupCaptureEnvironment()
    const onFile = vi.fn()
    await mount(<Harness onFile={onFile}/>)

    await startCapture()
    expect(getDisplayMedia).toHaveBeenCalledExactlyOnceWith({ video: true, audio: false })
    expect(stop).toHaveBeenCalledTimes(1)
    expect(dom.pause).toHaveBeenCalledTimes(1)
    expect(dom.remove).toHaveBeenCalledTimes(1)
    expect(onFile).not.toHaveBeenCalled()
    expect(previewSvg()).not.toBeNull()
    expect(urls.previews()).toHaveLength(1)
    const previewUrl = urls.previews()[0]!
    expect(previewSvg()?.querySelector('image')?.getAttribute('href')).toBe(previewUrl)
    expect(urls.thumbnails()).toHaveLength(0)
    expect(urls.create).toHaveBeenCalledTimes(1)
    expect(urls.revoke).not.toHaveBeenCalled()
    expect(selectionRect()?.getAttribute('width')).toBe('400')
    expect(selectionRect()?.getAttribute('height')).toBe('300')

    await act(async () => {
      confirmButton()!.click()
      await tick()
    })
    expect(onFile).toHaveBeenCalledTimes(1)
    const file = onFile.mock.calls[0][0] as File
    expect(file).toBeInstanceOf(File)
    expect(file.name).toBe(CAPTURE_FILE_NAME)
    expect(file.type).toBe('image/png')
    expect(previewSvg()).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(previewUrl)
    const confirmedThumbnails = urls.thumbnails()
    expect(confirmedThumbnails).toHaveLength(1)
    expect(confirmedThumbnails[0]).not.toBe(previewUrl)
    expect(urls.revoke).not.toHaveBeenCalledWith(confirmedThumbnails[0])
    expect(dom.created.length).toBeGreaterThanOrEqual(2)
    expect(dom.created.every(element => element.width === 0 && element.height === 0)).toBe(true)
    expect(document.querySelector('[data-testid="quick-capture-confirmed"]')?.textContent)
      .toContain(CAPTURE_FILE_NAME)

    const remove = document.querySelectorAll<HTMLButtonElement>('[data-testid="quick-capture-confirmed"] button')
    expect(remove).toHaveLength(1)
    await act(async () => { remove[0]!.click() })
    expect(onFile).toHaveBeenLastCalledWith(null)
    expect(document.querySelector('[data-testid="quick-capture-confirmed"]')).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(confirmedThumbnails[0])
  })

  it('discards the private frame on cancel and leaves Escape to the surrounding dialog', async () => {
    const { dom, urls } = setupCaptureEnvironment()
    const onFile = vi.fn()
    const parentKey = vi.fn()
    await mount(<div onKeyDown={parentKey}><QuickCapture file={null} onFile={onFile}/></div>)
    await startCapture()
    expect(previewSvg()).not.toBeNull()
    const previewUrl = urls.previews()[0]!

    const escape = await pressKey(previewSvg()!, 'Escape')
    expect(escape.defaultPrevented).toBe(false)
    expect(parentKey).toHaveBeenCalledTimes(1)
    expect(previewSvg()).not.toBeNull()

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-cancel"]')!.click()
    })
    expect(previewSvg()).toBeNull()
    expect(onFile).not.toHaveBeenCalled()
    expect(urls.revoke).toHaveBeenCalledWith(previewUrl)
    expect(urls.thumbnails()).toHaveLength(0)
    expect(dom.created.every(element => element.width === 0 && element.height === 0)).toBe(true)
  })

  it('releases the private frame and reports a friendly notice when PNG encoding fails', async () => {
    const { dom, urls } = setupCaptureEnvironment({
      toBlob: call => call === 1 ? new Blob(['png'], { type: 'image/png' }) : null
    })
    const onFile = vi.fn()
    await mount(<QuickCapture file={null} onFile={onFile}/>)

    await startCapture()
    expect(previewSvg()).not.toBeNull()
    const previewUrl = urls.previews()[0]!
    await act(async () => {
      confirmButton()!.click()
      await tick()
    })
    expect(previewSvg()).toBeNull()
    expect(onFile).not.toHaveBeenCalled()
    expect(urls.revoke).toHaveBeenCalledWith(previewUrl)
    expect(urls.thumbnails()).toHaveLength(0)
    expect(dom.created.every(element => element.width === 0 && element.height === 0)).toBe(true)
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('无法生成选区图片')
  })
})

describe('QuickCapture selection gestures and keyboard', () => {
  it('keeps fractional coordinates on a scaled preview and rounds each crop edge only once', async () => {
    const { dom } = setupCaptureEnvironment()
    const onFile = vi.fn()
    await mount(<Harness onFile={onFile}/>)
    await startCapture()
    const svg = previewSvg()!
    setSvgBounds(svg, 320, 240)
    await dispatchPointer(svg, 'pointerdown', { clientX: 33, clientY: 24 })
    await dispatchPointer(svg, 'pointermove', { clientX: 154, clientY: 144 })
    await dispatchPointer(svg, 'pointerup', { clientX: 154, clientY: 144 })
    expect(Number(selectionRect()?.getAttribute('x'))).toBeCloseTo(41.25, 10)
    expect(Number(selectionRect()?.getAttribute('width'))).toBeCloseTo(151.25, 10)
    expect(onFile).not.toHaveBeenCalled()
    await act(async () => { confirmButton()!.click(); await tick() })
    expect(dom.drawImage).toHaveBeenLastCalledWith(dom.created[0], 41, 30, 152, 150, 0, 0, 152, 150)
    expect(onFile).toHaveBeenCalledTimes(1)
  })

  it('supports drag creation, move, touch corner resize, keyboard nudges and crops in SVG coordinates without swallowing unrelated keys', async () => {
    const { dom, urls } = setupCaptureEnvironment()
    const onFile = vi.fn()
    const parentKey = vi.fn()
    await mount(<div onKeyDown={parentKey}><Harness onFile={onFile}/></div>)
    await startCapture()
    const previewUrl = urls.previews()[0]!

    const svg = previewSvg()!
    setSvgBounds(svg, 400, 300)
    const tab = await pressKey(svg, 'Tab')
    expect(tab.defaultPrevented).toBe(false)
    expect(parentKey).toHaveBeenCalledTimes(1)

    await dispatchPointer(svg, 'pointerdown', { clientX: 40, clientY: 30 })
    await dispatchPointer(svg, 'pointermove', { clientX: 240, clientY: 180 })
    await dispatchPointer(svg, 'pointerup', { clientX: 240, clientY: 180 })
    expect(selectionRect()?.getAttribute('x')).toBe('40')
    expect(selectionRect()?.getAttribute('y')).toBe('30')
    expect(selectionRect()?.getAttribute('width')).toBe('200')
    expect(selectionRect()?.getAttribute('height')).toBe('150')

    await dispatchPointer(svg, 'pointerdown', { clientX: 10, clientY: 10 })
    await dispatchPointer(svg, 'pointermove', { clientX: 12, clientY: 12 })
    await dispatchPointer(svg, 'pointerup', { clientX: 12, clientY: 12 })
    expect(selectionRect()?.getAttribute('width')).toBe('200')

    await dispatchPointer(selectionRect()!, 'pointerdown', { clientX: 100, clientY: 80 })
    await dispatchPointer(svg, 'pointermove', { clientX: 120, clientY: 100 })
    await dispatchPointer(svg, 'pointerup', { clientX: 120, clientY: 100 })
    expect(selectionRect()?.getAttribute('x')).toBe('60')
    expect(selectionRect()?.getAttribute('y')).toBe('50')

    await pressKey(svg, 'ArrowRight')
    await pressKey(svg, 'ArrowDown', { shiftKey: true })
    expect(selectionRect()?.getAttribute('x')).toBe('66')
    expect(selectionRect()?.getAttribute('width')).toBe('200')
    expect(selectionRect()?.getAttribute('height')).toBe('156')

    const stage = document.querySelector<HTMLElement>('[data-testid="quick-capture-stage"]')!
    const touchMove = new Event('touchmove', { bubbles: true, cancelable: true })
    stage.dispatchEvent(touchMove)
    expect(touchMove.defaultPrevented).toBe(true)

    await dispatchPointer(document.querySelector('[data-testid="quick-capture-handle-se"]')!, 'pointerdown', {
      pointerId: 7, pointerType: 'touch', clientX: 266, clientY: 206
    })
    await dispatchPointer(svg, 'pointermove', {
      pointerId: 7, pointerType: 'touch', clientX: 116, clientY: 86
    })
    await dispatchPointer(svg, 'pointerup', {
      pointerId: 7, pointerType: 'touch', clientX: 116, clientY: 86
    })
    expect(selectionRect()?.getAttribute('x')).toBe('66')
    expect(selectionRect()?.getAttribute('y')).toBe('50')
    // CSS-to-image scaling may introduce subpixel error. The crop below must still be pixel-exact.
    expect(Number(selectionRect()?.getAttribute('width'))).toBeCloseTo(50, 10)
    expect(Number(selectionRect()?.getAttribute('height'))).toBeCloseTo(36, 10)

    await act(async () => {
      confirmButton()!.click()
      await tick()
    })
    expect(onFile).toHaveBeenCalledTimes(1)
    expect(dom.drawImage).toHaveBeenLastCalledWith(dom.created[0], 66, 50, 50, 36, 0, 0, 50, 36)
    expect(urls.revoke).toHaveBeenCalledWith(previewUrl)
    expect(urls.thumbnails()).toHaveLength(1)
    expect(urls.revoke).not.toHaveBeenCalledWith(urls.thumbnails()[0])
  })
})

describe('QuickCapture release on assistant switch, close and pending picker', () => {
  it('discards a late stream after canceling a pending request', async () => {
    const pending = deferred<MediaStream>()
    stubMediaDevices({ getDisplayMedia: vi.fn(() => pending.promise) })
    const onFile = vi.fn()
    await mount(<QuickCapture file={null} onFile={onFile}/>)
    await act(async () => { startButton()!.click() })
    const cancel = Array.from(document.querySelectorAll('button')).find(button => button.textContent === '取消')
    expect(cancel).toBeDefined()
    await act(async () => { cancel!.click() })
    expect(startButton()?.disabled).toBe(false)
    const { stream, stop } = fakeStream()
    await act(async () => { pending.resolve(stream); await tick() })
    expect(stop).toHaveBeenCalled()
    expect(onFile).not.toHaveBeenCalled()
    expect(previewSvg()).toBeNull()
  })

  it('stops a late stream after unmount while the system picker is still pending', async () => {
    const pending = deferred<MediaStream>()
    stubMediaDevices({ getDisplayMedia: vi.fn(() => pending.promise) })
    const onFile = vi.fn()
    const { unmount } = await mount(<QuickCapture file={null} onFile={onFile}/>)
    await act(async () => { startButton()!.click() })
    expect(startButton()?.disabled).toBe(true)
    expect(startButton()?.textContent).toContain('正在选择屏幕')
    expect(document.querySelector('[role="status"]')?.textContent).toContain('请在系统窗口中选择要截取的屏幕')

    await unmount()
    const { stream, stop } = fakeStream()
    await act(async () => {
      pending.resolve(stream)
      await tick()
    })
    expect(stop).toHaveBeenCalledTimes(1)
    expect(onFile).not.toHaveBeenCalled()
  })

  it('stops a late stream after the capture is disabled while the picker is still pending', async () => {
    const pending = deferred<MediaStream>()
    stubMediaDevices({ getDisplayMedia: vi.fn(() => pending.promise) })
    const onFile = vi.fn()
    const { root } = await mount(<QuickCapture file={null} onFile={onFile}/>)
    await act(async () => { startButton()!.click() })
    expect(startButton()?.disabled).toBe(true)
    await act(async () => { root.render(<QuickCapture file={null} disabled onFile={onFile}/>) })
    const { stream, stop } = fakeStream()
    await act(async () => {
      pending.resolve(stream)
      await tick()
    })
    expect(stop).toHaveBeenCalledTimes(1)
    expect(previewSvg()).toBeNull()
    expect(onFile).not.toHaveBeenCalled()
  })

  it('releases the private preview URL and canvas when the dialog unmounts', async () => {
    const { dom, urls } = setupCaptureEnvironment()
    const onFile = vi.fn()
    const { unmount } = await mount(<Harness onFile={onFile}/>)
    await startCapture()
    expect(previewSvg()).not.toBeNull()
    const previewUrl = urls.previews()[0]!
    await unmount()
    expect(urls.revoke).toHaveBeenCalledWith(previewUrl)
    expect(dom.created.every(element => element.width === 0 && element.height === 0)).toBe(true)
    expect(onFile).not.toHaveBeenCalled()
  })

  it('clears a confirmed screenshot and late crop when the scope changes for the same assistant (account switch)', async () => {
    const { dom, urls, stop, getDisplayMedia } = setupCaptureEnvironment()
    const onFile = vi.fn()
    const scopeA = { account: 'a', assistant: 'same' }
    const scopeB = { account: 'b', assistant: 'same' }
    const { root } = await mount(<Harness scope={scopeA} onFile={onFile}/>)
    await startCapture()
    expect(previewSvg()).not.toBeNull()
    const previewUrl = urls.previews()[0]!
    await act(async () => {
      confirmButton()!.click()
      await tick()
    })
    expect(onFile).toHaveBeenCalledTimes(1)
    const confirmed = onFile.mock.calls[0][0] as File
    expect(document.querySelector('[data-testid="quick-capture-confirmed"]')?.textContent)
      .toContain(CAPTURE_FILE_NAME)
    expect(document.querySelector('[data-testid="quick-capture-keep-hint"]')?.textContent)
      .toContain('移除附件即可清除')
    expect(urls.revoke).toHaveBeenCalledWith(previewUrl)
    const confirmedThumbnail = urls.thumbnails()[0]!
    expect(confirmedThumbnail).not.toBe(previewUrl)
    expect(urls.revoke).not.toHaveBeenCalledWith(confirmedThumbnail)

    // Same assistant, different account/connection: the old confirmed file must not survive.
    await act(async () => { root.render(<Harness scope={scopeB} onFile={onFile}/>) })
    expect(onFile).toHaveBeenLastCalledWith(null)
    expect(document.querySelector('[data-testid="quick-capture-confirmed"]')).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(confirmedThumbnail)
    expect(previewSvg()).toBeNull()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(getDisplayMedia).toHaveBeenCalledTimes(1)
    expect(dom.created.every(element => element.width === 0 && element.height === 0)).toBe(true)
    expect(confirmed).toBeInstanceOf(File)
  })

  it('drops a late stream and a late crop after scope change or unmount without crossing accounts', async () => {
    const pending = deferred<MediaStream>()
    stubMediaDevices({ getDisplayMedia: vi.fn(() => pending.promise) })
    const onFile = vi.fn()
    const { root } = await mount(<Harness scope={{ account: 'a' }} onFile={onFile}/>)
    await act(async () => { startButton()!.click() })
    await act(async () => { root.render(<Harness scope={{ account: 'b' }} onFile={onFile}/>) })
    const { stream, stop } = fakeStream()
    await act(async () => { pending.resolve(stream); await tick() })
    expect(stop).toHaveBeenCalledTimes(1)
    expect(onFile).not.toHaveBeenCalled()
    expect(previewSvg()).toBeNull()
    await root.unmount()

    // Late crop: scope changes while the crop canvas is still encoding.
    const pendingBlob: Array<(blob: Blob | null) => void> = []
    const setup = setupCaptureEnvironment({
      toBlob: (call) => {
        if (call === 1) return new Blob(['png'], { type: 'image/png' })
        return new Blob(['late'], { type: 'image/png' })
      }
    })
    const baseToBlob = HTMLCanvasElement.prototype.toBlob
    Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
      configurable: true,
      writable: true,
      value: function (this: HTMLCanvasElement, callback: BlobCallback, type?: string) {
        // dom.created[0] is the full frame; dom.created[1] is the crop canvas.
        if (this !== setup.dom.created[1]) {
          baseToBlob.call(this, callback, type)
          return
        }
        pendingBlob.push(callback)
      }
    })
    const cropOnFile = vi.fn()
    const cropScopeA = { account: 'a' }
    const cropScopeB = { account: 'b' }
    const cropRoot = await mount(<Harness scope={cropScopeA} onFile={cropOnFile}/>)
    await startCapture()
    expect(previewSvg()).not.toBeNull()
    const previewUrl = setup.urls.previews()[0]!
    await act(async () => { confirmButton()!.click() })
    expect(pendingBlob).toHaveLength(1)
    expect(cropOnFile).not.toHaveBeenCalled()
    await act(async () => { cropRoot.root.render(<Harness scope={cropScopeB} onFile={cropOnFile}/>) })
    await act(async () => {
      for (const callback of pendingBlob.splice(0)) callback(new Blob(['late'], { type: 'image/png' }))
      await tick()
    })
    expect(cropOnFile).not.toHaveBeenCalled()
    expect(previewSvg()).toBeNull()
    expect(setup.stop).toHaveBeenCalledTimes(1)
    expect(setup.urls.revoke).toHaveBeenCalledWith(previewUrl)
    expect(setup.urls.thumbnails()).toHaveLength(0)
  })

  it('keeps the already confirmed draft when disabled but still releases unconfirmed preview and streams', async () => {
    const confirmed = new File(['confirmed'], CAPTURE_FILE_NAME, { type: 'image/png' })
    const { dom, urls } = setupCaptureEnvironment()
    const onFile = vi.fn()
    const { root } = await mount(<Harness initialFile={confirmed} onFile={onFile}/>)
    await act(async () => { root.render(<Harness initialFile={confirmed} disabled onFile={onFile}/>) })
    expect(onFile).not.toHaveBeenCalled()
    expect(document.querySelector('[data-testid="quick-capture-confirmed"]')?.textContent)
      .toContain(CAPTURE_FILE_NAME)
    expect(dom.created).toHaveLength(0)
    expect(urls.thumbnails()).toHaveLength(1)
    expect(urls.previews()).toHaveLength(0)
    const activeThumbnail = urls.thumbnails()[0]!
    expect(urls.revoke).not.toHaveBeenCalled()
    const remove = document.querySelectorAll<HTMLButtonElement>('[data-testid="quick-capture-confirmed"] button')
    expect(remove).toHaveLength(1)
    await act(async () => { remove[0]!.click() })
    expect(onFile).not.toHaveBeenCalled()
    expect(document.querySelector('[data-testid="quick-capture-confirmed"]')?.textContent)
      .toContain(CAPTURE_FILE_NAME)
    expect(urls.revoke).not.toHaveBeenCalledWith(activeThumbnail)
    await act(async () => { root.render(<Harness initialFile={confirmed} onFile={onFile}/>) })
    expect(urls.thumbnails()).toEqual([activeThumbnail])
    const enabledRemove = document.querySelectorAll<HTMLButtonElement>('[data-testid="quick-capture-confirmed"] button')
    await act(async () => { enabledRemove[0]!.click() })
    expect(onFile).toHaveBeenLastCalledWith(null)
    expect(urls.previews()).toHaveLength(0)
    expect(document.querySelector('[data-testid="quick-capture-confirmed"]')).toBeNull()
    expect(urls.revoke).toHaveBeenCalledExactlyOnceWith(activeThumbnail)
  })

  it('releases the private preview when disabled or when the confirmed file prop changes (assistant switch)', async () => {
    const { dom, urls } = setupCaptureEnvironment()
    const onFile = vi.fn()
    const { root } = await mount(<QuickCapture file={null} onFile={onFile}/>)
    await startCapture()
    expect(previewSvg()).not.toBeNull()
    const firstPreviewUrl = urls.previews()[0]!
    await act(async () => { root.render(<QuickCapture file={null} disabled onFile={onFile}/>) })
    expect(previewSvg()).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(firstPreviewUrl)
    expect(dom.created.every(element => element.width === 0 && element.height === 0)).toBe(true)
    expect(onFile).not.toHaveBeenCalled()

    await act(async () => { root.render(<QuickCapture file={null} onFile={onFile}/>) })
    await startCapture()
    expect(previewSvg()).not.toBeNull()
    const secondPreviewUrl = urls.previews()[1]!
    expect(secondPreviewUrl).not.toBe(firstPreviewUrl)
    const other = new File(['other'], 'other.png', { type: 'image/png' })
    await act(async () => {
      root.render(<QuickCapture file={other} onFile={onFile}/>)
    })
    expect(previewSvg()).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(secondPreviewUrl)
    expect(dom.created.every(element => element.width === 0 && element.height === 0)).toBe(true)
  })
})
