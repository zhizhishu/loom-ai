// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { USER_ATTACHMENT_MAX_BYTES } from './user-attachments'
import {
  CAPTURE_FILE_NAME,
  CAPTURE_MAX_FILE_BYTES,
  CaptureError,
  availableDisplayCapture,
  canvasToPngBlob,
  captureProblem,
  captureSingleFrame,
  clampSelection,
  clientPointToImagePoint,
  cropFrameToFile,
  dragSelection,
  exportSelection,
  fullSelection,
  isUsableSelection,
  keyboardStep,
  moveSelection,
  nudgeSelection,
  releaseFrame,
  requestDisplayStream,
  resizeSelection,
  stopMediaStream
} from './quick-capture'

const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')

function setMediaDevices(value: unknown): void {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value })
}

function restoreMediaDevices(): void {
  if (originalMediaDevices) Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
  else delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices
}

function installCanvas(blob: Blob | null = new Blob(['png'], { type: 'image/png' })) {
  const drawImage = vi.fn()
  const context = {
    imageSmoothingEnabled: false,
    imageSmoothingQuality: 'low',
    drawImage
  } as unknown as CanvasRenderingContext2D
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockImplementation(() => context as unknown as CanvasRenderingContext2D)
  const originalToBlob = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'toBlob')
  Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
    configurable: true,
    writable: true,
    value: (callback: BlobCallback) => { callback(blob) }
  })
  return {
    drawImage,
    context,
    restore() {
      getContext.mockRestore()
      if (originalToBlob) Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', originalToBlob)
      else delete (HTMLCanvasElement.prototype as unknown as { toBlob?: unknown }).toBlob
    }
  }
}

function fakeVideo(width = 400, height = 300) {
  const video = document.createElement('video')
  Object.defineProperty(video, 'readyState', { configurable: true, value: 2 })
  Object.defineProperty(video, 'videoWidth', { configurable: true, value: width })
  Object.defineProperty(video, 'videoHeight', { configurable: true, value: height })
  Object.defineProperty(video, 'srcObject', { configurable: true, writable: true, value: null })
  const pause = vi.fn()
  const play = vi.fn(() => Promise.resolve())
  const originalRemove = video.remove.bind(video)
  const remove = vi.fn(() => { originalRemove() })
  video.pause = pause
  video.play = play
  video.remove = remove
  const originalCreateElement = document.createElement.bind(document)
  const createElement = vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    if (tag === 'video') return video
    return originalCreateElement(tag, options)
  }) as typeof document.createElement)
  return { video, pause, remove, restore: () => createElement.mockRestore() }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  restoreMediaDevices()
})

describe('display capture capability, stream request and failure mapping', () => {
  it('only exposes the standard handshake and always requests video without audio', async () => {
    setMediaDevices(undefined)
    expect(availableDisplayCapture()).toBeNull()
    setMediaDevices({})
    expect(availableDisplayCapture()).toBeNull()

    const stream = {} as MediaStream
    const getDisplayMedia = vi.fn(async () => stream)
    setMediaDevices({ getDisplayMedia })
    const devices = availableDisplayCapture()
    expect(devices).not.toBeNull()
    await expect(requestDisplayStream(devices!)).resolves.toBe(stream)
    expect(getDisplayMedia).toHaveBeenCalledExactlyOnceWith({ video: true, audio: false })
  })

  it('maps denial, picker cancellation and raw failures separately', () => {
    expect(captureProblem(Object.assign(new Error('secret'), { name: 'NotAllowedError' }))).toBe('denied')
    expect(captureProblem(Object.assign(new Error('secret'), { name: 'SecurityError' }))).toBe('denied')
    expect(captureProblem(Object.assign(new Error('secret'), { name: 'AbortError' }))).toBe('cancelled')
    expect(captureProblem(Object.assign(new Error('secret'), { name: 'NotFoundError' }))).toBe('cancelled')
    expect(captureProblem(new CaptureError('too-large'))).toBe('too-large')
    expect(captureProblem(new Error('secret'))).toBe('failed')
  })

  it('stops every track even when one stop throws', () => {
    const first = { stop: vi.fn(() => { throw new Error('stop failed') }) }
    const second = { stop: vi.fn() }
    const stream = { getTracks: () => [first, second] } as unknown as MediaStream
    stopMediaStream(stream)
    expect(first.stop).toHaveBeenCalledTimes(1)
    expect(second.stop).toHaveBeenCalledTimes(1)
    expect(() => stopMediaStream(null)).not.toThrow()
  })
})

describe('selection geometry and export width', () => {
  const frame = { width: 400, height: 300 }

  it('clamps, moves, restores tiny drags and resizes from each corner with a minimum edge', () => {
    expect(fullSelection(frame)).toEqual({ x: 0, y: 0, width: 400, height: 300 })
    expect(clampSelection({ x: -10, y: -20, width: 500, height: 400 }, frame))
      .toEqual({ x: 0, y: 0, width: 400, height: 300 })
    expect(moveSelection({ x: 50, y: 40, width: 100, height: 80 }, 500, -500, frame))
      .toEqual({ x: 300, y: 0, width: 100, height: 80 })
    expect(moveSelection({ x: 50, y: 40, width: 100, height: 80 }, Number.NaN, 1, frame))
      .toEqual({ x: 50, y: 40, width: 100, height: 80 })
    expect(dragSelection({ x: 300, y: 200 }, { x: 100, y: 50 }, frame))
      .toEqual({ x: 100, y: 50, width: 200, height: 150 })
    expect(isUsableSelection(dragSelection({ x: 10, y: 10 }, { x: 12, y: 12 }, frame), frame)).toBe(false)
    expect(isUsableSelection(dragSelection({ x: 10, y: 10 }, { x: 18, y: 18 }, frame), frame)).toBe(true)

    const rect = { x: 100, y: 80, width: 100, height: 80 }
    expect(resizeSelection(rect, 'se', { x: 500, y: 500 }, frame))
      .toEqual({ x: 100, y: 80, width: 300, height: 220 })
    expect(resizeSelection(rect, 'se', { x: 0, y: 0 }, frame))
      .toEqual({ x: 100, y: 80, width: 8, height: 8 })
    expect(resizeSelection(rect, 'nw', { x: 0, y: 0 }, frame))
      .toEqual({ x: 0, y: 0, width: 200, height: 160 })
    expect(resizeSelection(rect, 'sw', { x: 0, y: 300 }, frame))
      .toEqual({ x: 0, y: 80, width: 200, height: 220 })
    expect(resizeSelection(rect, 'ne', { x: 400, y: 0 }, frame))
      .toEqual({ x: 100, y: 0, width: 300, height: 160 })
  })

  it('nudges with arrows, resizes with Shift, exports integer pixels and maps SVG bounds', () => {
    const rect = { x: 50, y: 40, width: 100, height: 80 }
    expect(keyboardStep(frame)).toBe(6)
    expect(nudgeSelection(rect, frame, 'ArrowRight', false, 10))
      .toEqual({ x: 60, y: 40, width: 100, height: 80 })
    expect(nudgeSelection(rect, frame, 'ArrowUp', true, 10))
      .toEqual({ x: 50, y: 40, width: 100, height: 70 })
    expect(nudgeSelection(rect, frame, 'ArrowDown', true, 1000))
      .toEqual({ x: 50, y: 40, width: 100, height: 260 })
    expect(nudgeSelection(rect, frame, 'ArrowLeft', true, 1000))
      .toEqual({ x: 50, y: 40, width: 8, height: 80 })
    expect(nudgeSelection(rect, frame, 'Enter', false, 10)).toEqual(rect)
    expect(exportSelection({ x: 10.4, y: 20.6, width: 100, height: 50 }, frame))
      .toEqual({ x: 10, y: 21, width: 100, height: 50 })
    expect(exportSelection({ x: 399.6, y: 299.6, width: 10, height: 10 }, frame))
      .toEqual({ x: 399, y: 299, width: 1, height: 1 })
    expect(clientPointToImagePoint(50, 25, { left: 0, top: 0, width: 400, height: 300 }, frame))
      .toEqual({ x: 50, y: 25 })
    expect(clientPointToImagePoint(500, -5, { left: 0, top: 0, width: 400, height: 300 }, frame))
      .toEqual({ x: 400, y: 0 })
    expect(clientPointToImagePoint(1, 1, { left: 0, top: 0, width: 0, height: 0 }, frame)).toBeNull()
  })
})

describe('single-frame video capture and crop', () => {
  it('uses the video frame at real size, stops every track immediately and releases the canvas', async () => {
    const canvas = installCanvas()
    const fake = fakeVideo(4000, 3000)
    const trackStop = vi.fn()
    const audioStop = vi.fn()
    const track = { stop: trackStop, readyState: 'live' }
    const stream = {
      getVideoTracks: () => [track],
      getAudioTracks: () => [],
      getTracks: () => [track, { stop: audioStop }]
    } as unknown as MediaStream
    try {
      const frame = await captureSingleFrame(stream)
      expect(frame.width).toBe(4000)
      expect(frame.height).toBe(3000)
      expect(fake.video.srcObject).toBeNull()
      expect(fake.pause).toHaveBeenCalledTimes(1)
      expect(fake.remove).toHaveBeenCalledTimes(1)
      expect(canvas.drawImage).toHaveBeenCalledExactlyOnceWith(fake.video, 0, 0, 4000, 3000)
      expect(trackStop).toHaveBeenCalledTimes(1)
      expect(audioStop).toHaveBeenCalledTimes(1)
      releaseFrame(frame)
      expect(frame.canvas.width).toBe(0)
      expect(frame.canvas.height).toBe(0)
    } finally {
      canvas.restore()
      fake.restore()
    }
  })

  it('refuses audio streams and empty streams while still stopping every returned track', async () => {
    const audioStop = vi.fn()
    const videoStop = vi.fn()
    const audioStream = {
      getVideoTracks: () => [{ stop: videoStop, readyState: 'live' }],
      getAudioTracks: () => [{ stop: audioStop }],
      getTracks: () => [{ stop: videoStop }, { stop: audioStop }]
    } as unknown as MediaStream
    await expect(captureSingleFrame(audioStream)).rejects.toMatchObject({ code: 'unexpected-audio' })
    expect(audioStop).toHaveBeenCalledTimes(1)
    expect(videoStop).toHaveBeenCalledTimes(1)

    const emptyAudioStop = vi.fn()
    const emptyStream = {
      getVideoTracks: () => [],
      getAudioTracks: () => [],
      getTracks: () => [{ stop: emptyAudioStop }]
    } as unknown as MediaStream
    await expect(captureSingleFrame(emptyStream)).rejects.toMatchObject({ code: 'no-video' })
    expect(emptyAudioStop).toHaveBeenCalledTimes(1)
  })

  it('rejects an already-ready video with no pixels and still stops the stream', async () => {
    const canvas = installCanvas()
    const fake = fakeVideo(0, 0)
    const trackStop = vi.fn()
    const track = { stop: trackStop, readyState: 'live' }
    const stream = {
      getVideoTracks: () => [track],
      getAudioTracks: () => [],
      getTracks: () => [track]
    } as unknown as MediaStream
    try {
      await expect(captureSingleFrame(stream)).rejects.toMatchObject({ code: 'empty-frame' })
      expect(fake.remove).toHaveBeenCalledTimes(1)
      expect(trackStop).toHaveBeenCalledTimes(1)
      expect(canvas.drawImage).not.toHaveBeenCalled()
    } finally {
      canvas.restore()
      fake.restore()
    }
  })

  it('uses the real composer attachment byte limit and crops only the selection into a PNG File', async () => {
    expect(CAPTURE_MAX_FILE_BYTES).toBe(USER_ATTACHMENT_MAX_BYTES)

    const canvas = installCanvas(new Blob(['png'], { type: 'image/png' }))
    try {
      const frame = {
        width: 100,
        height: 80,
        canvas: { width: 100, height: 80 } as HTMLCanvasElement
      }
      const file = await cropFrameToFile(frame, { x: 10, y: 8, width: 50, height: 40 })
      expect(file).toBeInstanceOf(File)
      expect(file.name).toBe(CAPTURE_FILE_NAME)
      expect(file.type).toBe('image/png')
      expect(file.size).toBe(3)
      expect(canvas.drawImage).toHaveBeenCalledExactlyOnceWith(frame.canvas, 10, 8, 50, 40, 0, 0, 50, 40)
      await expect(cropFrameToFile(frame, { x: 0, y: 0, width: 2, height: 2 }))
        .rejects.toMatchObject({ code: 'invalid-selection' })
    } finally {
      canvas.restore()
    }

    const oversized = installCanvas({ size: CAPTURE_MAX_FILE_BYTES + 1 } as Blob)
    try {
      const frame = {
        width: 100,
        height: 80,
        canvas: { width: 100, height: 80 } as HTMLCanvasElement
      }
      await expect(cropFrameToFile(frame, { x: 0, y: 0, width: 50, height: 40 }))
        .rejects.toMatchObject({ code: 'too-large' })
    } finally {
      oversized.restore()
    }

    const empty = installCanvas(null)
    try {
      await expect(canvasToPngBlob(document.createElement('canvas')))
        .rejects.toMatchObject({ code: 'encode-failed' })
    } finally {
      empty.restore()
    }
  })
})
