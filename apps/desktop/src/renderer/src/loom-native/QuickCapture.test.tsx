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
  it('omits the action and idle chrome when getDisplayMedia is unavailable', async () => {
    stubMediaDevices({})
    await mount(<QuickCapture file={null} onFile={() => {}}/>)
    expect(startButton()).toBeNull()
    expect(document.querySelectorAll('button')).toHaveLength(0)
    expect(document.querySelector('[data-testid="quick-capture"]')?.textContent).toBe('')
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
    expect(document.querySelector('[data-testid="quick-capture-keep-hint"]')).toBeNull()
    expect(document.querySelector('[data-testid="quick-capture-open-review"]')).not.toBeNull()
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

  it('reviews only confirmed crops manually, keeps at most the marked previous crop, and forgets it on removal', async () => {
    const { dom, urls } = setupCaptureEnvironment()
    const onFile = vi.fn()
    const scopeA = { account: 'a' }
    const { root, unmount } = await mount(<Harness scope={scopeA} onFile={onFile}/>)

    await startCapture()
    const previewUrl = urls.previews()[0]!
    await act(async () => { confirmButton()!.click(); await tick() })
    const first = onFile.mock.calls[0][0] as File
    const firstThumb = urls.thumbnails()[0]!
    expect(document.querySelector('[data-testid="quick-capture-open-review"]')).not.toBeNull()
    expect(urls.create).toHaveBeenCalledTimes(2)
    expect(urls.revoke).toHaveBeenCalledWith(previewUrl)
    expect(first.name).toBe(CAPTURE_FILE_NAME)
    await startCapture()
    await act(async () => { confirmButton()!.click(); await tick() })
    const second = onFile.mock.calls[1][0] as File
    expect(second).not.toBe(first)
    const secondThumb = urls.thumbnails().at(-1)!
    expect(document.querySelector('[data-testid="quick-capture-open-previous"]')).toBeNull()
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-toggle-comparison"]')!.click() })
    expect(document.querySelector('[data-testid="quick-capture-toggle-comparison"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('[data-testid="quick-capture-open-previous"]')).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(firstThumb)
    expect(urls.revoke).not.toHaveBeenCalledWith(secondThumb)
    // Re-render the same confirmed file: the explicit mark and thumbnail stay untouched.
    await act(async () => { root.render(<Harness scope={scopeA} onFile={onFile}/>) })
    expect(document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-toggle-comparison"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(urls.revoke).not.toHaveBeenCalledWith(secondThumb)
    const secondThumbStillActive = urls.thumbnails().at(-1)!
    expect(secondThumbStillActive).toBe(secondThumb)
    // The explicitly marked crop was the immediately previous one, so it stays as the
    // single previous reference after the next confirmation (never the full frame).
    const secondThumbBeforeThird = urls.thumbnails().at(-1)!
    await startCapture()
    await act(async () => { confirmButton()!.click(); await tick() })
    expect(onFile).toHaveBeenCalledTimes(3)
    const third = onFile.mock.calls[2][0] as File
    expect(third).not.toBe(second)
    const previousButton = document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-previous"]')
    expect(previousButton).not.toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(secondThumbBeforeThird)
    const thirdThumb = urls.thumbnails().at(-1)!
    expect(urls.revoke).not.toHaveBeenCalledWith(thirdThumb)
    await act(async () => { previousButton!.click() })
    const previousReviewUrl = document.querySelector('[data-testid="quick-capture-review-image"]')!.getAttribute('src')!
    expect(urls.create.mock.calls.at(-1)?.[0]).toBe(second)
    expect(urls.revoke).not.toHaveBeenCalledWith(thirdThumb)
    // Opening the current crop's review replaces the dialog URL and revokes the previous one.
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-review"]')!.click() })
    expect(urls.revoke).toHaveBeenCalledWith(previousReviewUrl)
    expect(urls.create.mock.calls.at(-1)?.[0]).toBe(third)
    const thirdReviewUrl = document.querySelector('[data-testid="quick-capture-review-image"]')!.getAttribute('src')!
    // Explicit removal forgets the review dialog, review URL, mark and confirmed thumbnail at once.
    await act(async () => {
      document.querySelectorAll<HTMLButtonElement>('[data-testid="quick-capture-confirmed"] button')[0]!.click()
    })
    expect(onFile).toHaveBeenLastCalledWith(null)
    expect(document.querySelector('[data-testid="quick-capture-review-dialog"]')).toBeNull()
    expect(document.querySelector('[data-testid="quick-capture-open-previous"]')).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(thirdReviewUrl)
    expect(urls.revoke).toHaveBeenCalledWith(thirdThumb)
    expect(dom.created.every(element => element.width === 0 && element.height === 0)).toBe(true)
    await unmount()
  })

  it('reviews the confirmed crop and keeps one marked previous only while the user selects it', async () => {
    const { dom, urls } = setupCaptureEnvironment()
    const onFile = vi.fn()
    const scopeA = { account: 'a' }
    const scopeB = { account: 'b' }
    const { root, unmount } = await mount(<Harness scope={scopeA} onFile={onFile}/>)

    await startCapture()
    const previewUrl = urls.previews()[0]!
    await act(async () => { confirmButton()!.click(); await tick() })
    const first = onFile.mock.calls[0][0] as File
    const firstThumb = urls.thumbnails()[0]!
    expect(document.querySelector('[data-testid="quick-capture-open-review"]')).not.toBeNull()
    expect(urls.create).toHaveBeenCalledTimes(2)
    expect(urls.revoke).toHaveBeenCalledWith(previewUrl)

    // Manual review opens a dialog over the confirmed File only; closing revokes its URL.
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-review"]')!.click() })
    const review = document.querySelector<HTMLElement>('[data-testid="quick-capture-review-dialog"]')!
    expect(review.querySelector('.ln-computer-picture img')).not.toBeNull()
    expect(review.querySelector('.ln-form-actions button.ln-action')).not.toBeNull()
    const firstReviewUrl = review.querySelector('img')!.getAttribute('src')!
    expect(firstReviewUrl).not.toBe(previewUrl)
    expect(firstReviewUrl).not.toBe(firstThumb)
    expect(urls.revoke).not.toHaveBeenCalledWith(firstThumb)
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-review-close"]')!.click() })
    expect(document.querySelector('[data-testid="quick-capture-review-dialog"]')).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(firstReviewUrl)
    expect(urls.revoke).not.toHaveBeenCalledWith(firstThumb)

    // Mark the confirmed crop, then confirm another crop: the marked one survives as previous.
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-toggle-comparison"]')!.click() })
    expect(document.querySelector('[data-testid="quick-capture-open-previous"]')).toBeNull()
    await startCapture()
    const secondPreview = urls.previews().at(-1)!
    await act(async () => { confirmButton()!.click(); await tick() })
    const second = onFile.mock.calls[1][0] as File
    expect(second).not.toBe(first)
    expect(urls.revoke).toHaveBeenCalledWith(secondPreview)
    const previousButton = document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-previous"]')
    expect(previousButton).not.toBeNull()
    // The mark retains only the confirmed File, not the old thumbnail URL.
    expect(urls.revoke).toHaveBeenCalledWith(firstThumb)
    await act(async () => { previousButton!.click() })
    const reviewImg = document.querySelector<HTMLImageElement>('[data-testid="quick-capture-review-image"]')!
    const previousReviewUrl = reviewImg.getAttribute('src')!
    expect(previousReviewUrl).not.toBe(firstThumb)
    expect(previousReviewUrl).not.toBe(secondPreview)
    expect(urls.create.mock.calls.at(-1)?.[0]).toBe(first)
    expect(urls.revoke).not.toHaveBeenCalledWith(previousReviewUrl)
    // Scope change closes the dialog and forgets the marked previous crop.
    await act(async () => { root.render(<Harness scope={scopeB} onFile={onFile}/>) })
    expect(document.querySelector('[data-testid="quick-capture-review-dialog"]')).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(previousReviewUrl)
    expect(onFile).toHaveBeenLastCalledWith(null)
    expect(document.querySelector('[data-testid="quick-capture-confirmed"]')).toBeNull()
    expect(document.querySelector('[data-testid="quick-capture-open-previous"]')).toBeNull()

    // A fresh confirmed crop starts without any persisted previous mark; explicit user removal forgets it.
    await startCapture()
    await act(async () => { confirmButton()!.click(); await tick() })
    expect(onFile).toHaveBeenCalledTimes(4)
    expect(document.querySelector('[data-testid="quick-capture-open-previous"]')).toBeNull()
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-toggle-comparison"]')!.click() })
    expect(document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-toggle-comparison"]')?.getAttribute('aria-pressed')).toBe('true')
    const thirdThumb = urls.thumbnails().at(-1)!
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-review"]')!.click() })
    const thirdReviewUrl = document.querySelector('[data-testid="quick-capture-review-image"]')!.getAttribute('src')!
    await act(async () => {
      document.querySelectorAll<HTMLButtonElement>('[data-testid="quick-capture-confirmed"] button')[0]!.click()
    })
    expect(onFile).toHaveBeenLastCalledWith(null)
    expect(document.querySelector('[data-testid="quick-capture-review-dialog"]')).toBeNull()
    expect(document.querySelector('[data-testid="quick-capture-confirmed"]')).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(thirdReviewUrl)
    expect(urls.revoke).toHaveBeenCalledWith(thirdThumb)
    expect(document.querySelector('[data-testid="quick-capture-open-review"]')).toBeNull()
    expect(dom.created.every(element => element.width === 0 && element.height === 0)).toBe(true)
    expect(urls.previews()).toHaveLength(3)
    await unmount()
  })

  it('forgets the marked crop and its review URL without removing the current attachment', async () => {
    const { urls } = setupCaptureEnvironment()
    const first = new File(['first'], CAPTURE_FILE_NAME, { type: 'image/png' })
    const onFile = vi.fn()
    await mount(<Harness initialFile={first} onFile={onFile}/>)
    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-toggle-comparison"]')!
    await act(async () => { toggle.click() })
    await act(async () => { toggle.click() })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { toggle.click() })
    await startCapture()
    await act(async () => { confirmButton()!.click(); await tick() })
    const currentThumbnail = urls.thumbnails().at(-1)!
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-previous"]')!.click() })
    const previousUrl = document.querySelector('[data-testid="quick-capture-review-image"]')!.getAttribute('src')!
    expect(urls.create.mock.calls.at(-1)?.[0]).toBe(first)
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-forget-previous"]')!.click() })
    expect(urls.revoke).toHaveBeenCalledWith(previousUrl)
    expect(urls.revoke).not.toHaveBeenCalledWith(currentThumbnail)
    expect(document.querySelector('[data-testid="quick-capture-open-previous"]')).toBeNull()
    expect(document.querySelector('[data-testid="quick-capture-review-dialog"]')).toBeNull()
    expect(document.querySelector('[data-testid="quick-capture-confirmed"]')).not.toBeNull()
    expect(onFile).toHaveBeenCalledTimes(1)
  })

  it('hides an obsolete crop and revokes both URLs even if its owner delays the scope clear', async () => {
    const urls = stubObjectUrls()
    const onFile = vi.fn()
    const file = new File(['old'], CAPTURE_FILE_NAME, { type: 'image/png' })
    const { root } = await mount(<QuickCapture scope="a" file={file} onFile={onFile}/>)
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-toggle-comparison"]')!.click() })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-review"]')!.click() })
    expect(urls.thumbnails()).toHaveLength(2)
    await act(async () => { root.render(<QuickCapture scope="b" file={file} onFile={onFile}/>) })
    expect(onFile).toHaveBeenCalledExactlyOnceWith(null)
    expect(document.querySelector('[data-testid="quick-capture-confirmed"]')).toBeNull()
    expect(document.querySelector('[data-testid="quick-capture-review-controls"]')).toBeNull()
    expect(document.querySelector('[data-testid="quick-capture-review-dialog"]')).toBeNull()
    for (const url of urls.thumbnails()) expect(urls.revoke).toHaveBeenCalledWith(url)
    const next = new File(['new'], CAPTURE_FILE_NAME, { type: 'image/png' })
    await act(async () => { root.render(<QuickCapture scope="b" file={next} onFile={onFile}/>) })
    expect(document.querySelector('[data-testid="quick-capture-toggle-comparison"]')?.getAttribute('aria-pressed')).toBe('false')
    expect(document.querySelector('[data-testid="quick-capture-open-previous"]')).toBeNull()
  })

  it('closes review when disabled, externally replaced, escaped or unmounted and forgets a replaced crop', async () => {
    const confirmed = new File(['one'], CAPTURE_FILE_NAME, { type: 'image/png' })
    const replacement = new File(['two'], CAPTURE_FILE_NAME, { type: 'image/png' })
    const urls = stubObjectUrls()
    const onFile = vi.fn()
    const { root, unmount } = await mount(<QuickCapture file={confirmed} onFile={onFile}/>)

    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-toggle-comparison"]')!.click() })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-review"]')!.click() })
    const disabledUrl = document.querySelector('[data-testid="quick-capture-review-image"]')!.getAttribute('src')!
    await act(async () => { root.render(<QuickCapture file={confirmed} disabled onFile={onFile}/>) })
    expect(document.querySelector('[data-testid="quick-capture-review-dialog"]')).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(disabledUrl)
    expect(document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-toggle-comparison"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(onFile).not.toHaveBeenCalled()
    await act(async () => { root.render(<QuickCapture file={confirmed} onFile={onFile}/>) })
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-review"]')!.click() })
    const reviewUrl = document.querySelector('[data-testid="quick-capture-review-image"]')!.getAttribute('src')!

    // External replacement/withdrawal clears the confirmed file, its mark and the open review URL.
    await act(async () => { root.render(<QuickCapture file={replacement} onFile={onFile}/>) })
    expect(document.querySelector('[data-testid="quick-capture-review-dialog"]')).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(reviewUrl)
    expect(document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-toggle-comparison"]')?.getAttribute('aria-pressed')).toBe('false')
    expect(urls.previews()).toHaveLength(0)

    await unmount()
    // Escape closes the review dialog without reaching a surrounding dialog.
    const parentKey = vi.fn()
    const second = new File(['three'], CAPTURE_FILE_NAME, { type: 'image/png' })
    const { unmount: unmountSecond } = await mount(
      <div onKeyDown={parentKey}><QuickCapture file={second} onFile={onFile}/></div>
    )
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-review"]')!.click() })
    const openUrl = document.querySelector('[data-testid="quick-capture-review-image"]')!.getAttribute('src')!
    await pressKey(document.querySelector('[data-testid="quick-capture-review-dialog"]')!, 'Escape')
    expect(document.querySelector('[data-testid="quick-capture-review-dialog"]')).toBeNull()
    expect(parentKey).not.toHaveBeenCalled()
    expect(urls.revoke).toHaveBeenCalledWith(openUrl)
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-review"]')!.click() })
    const bodyUrl = document.querySelector('[data-testid="quick-capture-review-image"]')!.getAttribute('src')!
    const outside = document.body.appendChild(document.createElement('button'))
    expect((await pressKey(outside, 'Escape')).defaultPrevented).toBe(false)
    expect(urls.revoke).not.toHaveBeenCalledWith(bodyUrl)
    outside.remove()
    expect((await pressKey(document.body, 'Escape')).defaultPrevented).toBe(true)
    expect(document.querySelector('[data-testid="quick-capture-review-dialog"]')).toBeNull()
    expect(urls.revoke).toHaveBeenCalledWith(bodyUrl)
    await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="quick-capture-open-review"]')!.click() })
    const unmountUrl = document.querySelector('[data-testid="quick-capture-review-image"]')!.getAttribute('src')!
    await unmountSecond()
    expect(urls.revoke).toHaveBeenCalledWith(unmountUrl)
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
