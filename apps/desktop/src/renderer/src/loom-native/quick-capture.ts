import { USER_ATTACHMENT_MAX_BYTES } from './user-attachments'

/**
 * Quick-capture screen region helpers.
 *
 * Interaction reference: rokbot `packages/web-ui/src/components/workspace/SpotlightShell.tsx`
 * (MIT, see LICENSES.md); LOOM keeps its own dialog/state contract. One capture path:
 * the browser's explicit `getDisplayMedia({ video: true, audio: false })` handshake plus
 * one hidden `<video>` frame. No Electron bridge/desktopCapturer, ImageCapture, upload,
 * disk write or send. The full frame keeps its real pixels; only the selection is cropped
 * and checked against the existing composer attachment byte limit.
 */

export type CaptureFrameSize = { width: number; height: number }
export type CaptureRect = { x: number; y: number; width: number; height: number }
export type CaptureBounds = { left: number; top: number; width: number; height: number }
export type CaptureCorner = 'nw' | 'ne' | 'sw' | 'se'

export type CaptureErrorCode =
  | 'unsupported'
  | 'no-video'
  | 'unexpected-audio'
  | 'empty-frame'
  | 'invalid-selection'
  | 'too-large'
  | 'encode-failed'

export class CaptureError extends Error {
  readonly code: CaptureErrorCode

  constructor(code: CaptureErrorCode) {
    super(code)
    this.name = 'CaptureError'
    this.code = code
  }
}

export type DisplayCaptureApi = {
  getDisplayMedia(constraints: { video: true; audio: false }): Promise<MediaStream>
}

export type CapturedFrame = {
  readonly canvas: HTMLCanvasElement
  readonly width: number
  readonly height: number
}

export type CaptureFailureKind = 'denied' | 'cancelled' | 'failed'
export type CaptureProblem = CaptureErrorCode | CaptureFailureKind

export const CAPTURE_MIN_SELECTION_EDGE = 8
export const CAPTURE_FILE_NAME = 'screen-capture.png'
export const CAPTURE_MAX_FILE_BYTES = USER_ATTACHMENT_MAX_BYTES

/** Only expose the action when the standard display-capture handshake exists. */
export function availableDisplayCapture(): DisplayCaptureApi | null {
  if (typeof navigator === 'undefined') return null
  try {
    const mediaDevices = (navigator as unknown as { mediaDevices?: Partial<DisplayCaptureApi> }).mediaDevices
    return mediaDevices && typeof mediaDevices.getDisplayMedia === 'function'
      ? mediaDevices as DisplayCaptureApi
      : null
  } catch {
    return null
  }
}

/** Always let the system picker and its permission handshake run; never bypass Electron. */
export function requestDisplayStream(devices: DisplayCaptureApi): Promise<MediaStream> {
  return devices.getDisplayMedia({ video: true, audio: false })
}

export function stopMediaStream(stream: MediaStream | null | undefined): void {
  if (!stream) return
  let tracks: MediaStreamTrack[] = []
  try {
    tracks = typeof stream.getTracks === 'function'
      ? stream.getTracks()
      : [
          ...(typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks() : []),
          ...(typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : [])
        ]
  } catch {
    return
  }
  for (const track of tracks) {
    try {
      track.stop()
    } catch {
      // Keep stopping the remaining tracks.
    }
  }
}

export function captureProblem(error: unknown): CaptureProblem {
  if (error instanceof CaptureError) return error.code
  const name = error && typeof error === 'object' && 'name' in error
    ? String((error as { name?: unknown }).name ?? '')
    : ''
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return 'denied'
  if (name === 'AbortError' || name === 'NotFoundError') return 'cancelled'
  return 'failed'
}

function waitForVideoFrame(video: HTMLVideoElement): Promise<void> {
  if (video.readyState >= 2) {
    return video.videoWidth > 0 && video.videoHeight > 0
      ? Promise.resolve()
      : Promise.reject(new CaptureError('empty-frame'))
  }
  return new Promise((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    function finish(error?: CaptureError): void {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      video.removeEventListener('loadeddata', onReady)
      video.removeEventListener('canplay', onReady)
      video.removeEventListener('error', onError)
      if (error) reject(error)
      else resolve()
    }
    function onReady(): void {
      if (video.videoWidth > 0 && video.videoHeight > 0) finish()
    }
    function onError(): void {
      finish(new CaptureError('empty-frame'))
    }
    video.addEventListener('loadeddata', onReady)
    video.addEventListener('canplay', onReady)
    video.addEventListener('error', onError)
    timer = setTimeout(() => finish(new CaptureError('empty-frame')), 5000)
    try {
      const playing = video.play?.()
      if (playing && typeof playing.catch === 'function') playing.catch(() => undefined)
    } catch {
      // The ready event, error event or timeout decides the result.
    }
  })
}

/**
 * Grab one still from the requested stream and stop every track in `finally`.
 * Audio tracks are refused (the request is video-only); a stream without a live
 * video track is refused as well.
 */
export async function captureSingleFrame(stream: MediaStream): Promise<CapturedFrame> {
  let video: HTMLVideoElement | null = null
  try {
    const audio = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : []
    const videoTracks = typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks() : []
    if (audio.length > 0) throw new CaptureError('unexpected-audio')
    const track = videoTracks[0]
    if (!track || track.readyState === 'ended') throw new CaptureError('no-video')
    video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.autoplay = true
    video.setAttribute('playsinline', '')
    video.setAttribute('aria-hidden', 'true')
    video.className = 'ln-sr-only'
    video.srcObject = stream
    document.body.append(video)
    await waitForVideoFrame(video)
    const width = video.videoWidth
    const height = video.videoHeight
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new CaptureError('empty-frame')
    context.drawImage(video, 0, 0, width, height)
    return { canvas, width, height }
  } finally {
    if (video) {
      try { video.pause?.() } catch { /* ignore */ }
      try { video.srcObject = null } catch { /* ignore */ }
      video.remove()
    }
    stopMediaStream(stream)
  }
}

export function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob !== 'function') {
      reject(new CaptureError('encode-failed'))
      return
    }
    try {
      canvas.toBlob(blob => {
        if (blob) resolve(blob)
        else reject(new CaptureError('encode-failed'))
      }, 'image/png')
    } catch {
      reject(new CaptureError('encode-failed'))
    }
  })
}

export function releaseFrame(frame: CapturedFrame | null | undefined): void {
  if (!frame) return
  try {
    frame.canvas.width = 0
    frame.canvas.height = 0
  } catch {
    // The canvas is already detached.
  }
}

function clampNumber(value: number, minimum: number, maximum: number): number {
  return Math.min(Math.max(value, minimum), maximum)
}

function minimumSelectionEdge(frame: CaptureFrameSize): number {
  return Math.max(1, Math.min(CAPTURE_MIN_SELECTION_EDGE, frame.width, frame.height))
}

export function fullSelection(frame: CaptureFrameSize): CaptureRect {
  return { x: 0, y: 0, width: frame.width, height: frame.height }
}

export function clampSelection(rect: CaptureRect, frame: CaptureFrameSize): CaptureRect {
  const width = clampNumber(rect.width, 0, frame.width)
  const height = clampNumber(rect.height, 0, frame.height)
  return {
    x: clampNumber(rect.x, 0, frame.width - width),
    y: clampNumber(rect.y, 0, frame.height - height),
    width,
    height
  }
}

export function moveSelection(rect: CaptureRect, dx: number, dy: number, frame: CaptureFrameSize): CaptureRect {
  const safe = clampSelection(rect, frame)
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return safe
  return {
    x: clampNumber(safe.x + dx, 0, frame.width - safe.width),
    y: clampNumber(safe.y + dy, 0, frame.height - safe.height),
    width: safe.width,
    height: safe.height
  }
}

export function dragSelection(
  anchor: { x: number; y: number },
  point: { x: number; y: number },
  frame: CaptureFrameSize
): CaptureRect {
  const ax = clampNumber(anchor.x, 0, frame.width)
  const ay = clampNumber(anchor.y, 0, frame.height)
  const px = clampNumber(point.x, 0, frame.width)
  const py = clampNumber(point.y, 0, frame.height)
  return {
    x: Math.min(ax, px),
    y: Math.min(ay, py),
    width: Math.abs(px - ax),
    height: Math.abs(py - ay)
  }
}

export function resizeSelection(
  rect: CaptureRect,
  corner: CaptureCorner,
  point: { x: number; y: number },
  frame: CaptureFrameSize
): CaptureRect {
  const safe = clampSelection(rect, frame)
  const minEdge = minimumSelectionEdge(frame)
  const px = clampNumber(point.x, 0, frame.width)
  const py = clampNumber(point.y, 0, frame.height)
  const left = safe.x
  const top = safe.y
  const right = safe.x + safe.width
  const bottom = safe.y + safe.height
  if (corner === 'se') {
    return {
      x: left,
      y: top,
      width: clampNumber(px, Math.min(left + minEdge, frame.width), frame.width) - left,
      height: clampNumber(py, Math.min(top + minEdge, frame.height), frame.height) - top
    }
  }
  if (corner === 'sw') {
    const nextLeft = clampNumber(px, 0, Math.max(0, right - minEdge))
    const nextBottom = clampNumber(py, Math.min(top + minEdge, frame.height), frame.height)
    return { x: nextLeft, y: top, width: right - nextLeft, height: nextBottom - top }
  }
  if (corner === 'ne') {
    const nextRight = clampNumber(px, Math.min(left + minEdge, frame.width), frame.width)
    const nextTop = clampNumber(py, 0, Math.max(0, bottom - minEdge))
    return { x: left, y: nextTop, width: nextRight - left, height: bottom - nextTop }
  }
  const nextLeft = clampNumber(px, 0, Math.max(0, right - minEdge))
  const nextTop = clampNumber(py, 0, Math.max(0, bottom - minEdge))
  return { x: nextLeft, y: nextTop, width: right - nextLeft, height: bottom - nextTop }
}

export function keyboardStep(frame: CaptureFrameSize): number {
  return Math.max(1, Math.round(Math.min(frame.width, frame.height) * 0.02))
}

export function nudgeSelection(
  rect: CaptureRect,
  frame: CaptureFrameSize,
  key: string,
  resize: boolean,
  step = keyboardStep(frame)
): CaptureRect {
  const safe = clampSelection(rect, frame)
  let dx = 0
  let dy = 0
  if (key === 'ArrowLeft') dx = -1
  else if (key === 'ArrowRight') dx = 1
  else if (key === 'ArrowUp') dy = -1
  else if (key === 'ArrowDown') dy = 1
  else return safe
  if (!resize) return moveSelection(safe, dx * step, dy * step, frame)
  const minEdge = minimumSelectionEdge(frame)
  let width = safe.width
  let height = safe.height
  if (dx < 0) width = Math.min(frame.width - safe.x, Math.max(minEdge, safe.width - step))
  if (dx > 0) width = Math.min(frame.width - safe.x, safe.width + step)
  if (dy < 0) height = Math.min(frame.height - safe.y, Math.max(minEdge, safe.height - step))
  if (dy > 0) height = Math.min(frame.height - safe.y, safe.height + step)
  return { x: safe.x, y: safe.y, width, height }
}

export function isUsableSelection(rect: CaptureRect, frame: CaptureFrameSize): boolean {
  const minEdge = minimumSelectionEdge(frame)
  return Number.isFinite(rect.x)
    && Number.isFinite(rect.y)
    && Number.isFinite(rect.width)
    && Number.isFinite(rect.height)
    && rect.x >= 0
    && rect.y >= 0
    && rect.width >= minEdge
    && rect.height >= minEdge
    && rect.x + rect.width <= frame.width + 1e-6
    && rect.y + rect.height <= frame.height + 1e-6
}

export function exportSelection(rect: CaptureRect, frame: CaptureFrameSize): CaptureRect {
  // Intersect each edge with the screen independently: never translate a rect wholly
  // or partly outside the frame back into view (that would reveal unselected pixels).
  const left = clampNumber(rect.x, 0, frame.width)
  const top = clampNumber(rect.y, 0, frame.height)
  const rightEdge = clampNumber(rect.x + rect.width, 0, frame.width)
  const bottomEdge = clampNumber(rect.y + rect.height, 0, frame.height)
  const x = clampNumber(Math.round(left), 0, Math.max(0, frame.width - 1))
  const y = clampNumber(Math.round(top), 0, Math.max(0, frame.height - 1))
  const right = clampNumber(Math.round(rightEdge), x + 1, frame.width)
  const bottom = clampNumber(Math.round(bottomEdge), y + 1, frame.height)
  return { x, y, width: right - x, height: bottom - y }
}

export function clientPointToImagePoint(
  clientX: number,
  clientY: number,
  bounds: CaptureBounds,
  frame: CaptureFrameSize
): { x: number; y: number } | null {
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null
  if (!(bounds.width > 0) || !(bounds.height > 0)) return null
  return {
    x: clampNumber(((clientX - bounds.left) / bounds.width) * frame.width, 0, frame.width),
    y: clampNumber(((clientY - bounds.top) / bounds.height) * frame.height, 0, frame.height)
  }
}

/** Crop the private full frame into the confirmed draft PNG; the caller owns the File. */
export async function cropFrameToFile(frame: CapturedFrame, selection: CaptureRect): Promise<File> {
  const size = { width: frame.width, height: frame.height }
  if (!isUsableSelection(selection, size)) throw new CaptureError('invalid-selection')
  const rect = exportSelection(selection, size)
  const canvas = document.createElement('canvas')
  canvas.width = rect.width
  canvas.height = rect.height
  try {
    const context = canvas.getContext('2d')
    if (!context) throw new CaptureError('encode-failed')
    context.drawImage(frame.canvas, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height)
    const blob = await canvasToPngBlob(canvas)
    if (blob.size <= 0) throw new CaptureError('encode-failed')
    if (blob.size > CAPTURE_MAX_FILE_BYTES) throw new CaptureError('too-large')
    return new File([blob], CAPTURE_FILE_NAME, { type: 'image/png', lastModified: Date.now() })
  } finally {
    canvas.width = 0
    canvas.height = 0
  }
}
