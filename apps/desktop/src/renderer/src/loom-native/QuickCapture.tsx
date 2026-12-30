import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent
} from 'react'
import { useUiText } from '../interface-language'
import { FormMessage } from './Controls'
import { Icon } from './icons'
import { PendingAttachments } from './UserAttachments'
import {
  CAPTURE_MAX_FILE_BYTES,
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
  stopMediaStream,
  type CaptureCorner,
  type CapturedFrame,
  type CaptureFrameSize,
  type CaptureProblem,
  type CaptureRect
} from './quick-capture'

/**
 * Real, explicit screen-region capture for the quick author flow.
 *
 * One capture path: the button is only rendered when `getDisplayMedia` exists, and calls
 * `getDisplayMedia({ video: true, audio: false })`. A hidden video grabs one frame and every
 * track stops immediately. The full screenshot is component-private until the user confirms
 * a crop; only the cropped PNG File leaves through `onFile`. Cancel, failure, disabled,
 * confirmed-file changes (assistant switch), dialog close/unmount and late streams all take
 * the same stop/release path. The optional `scope` token is owned by the caller (current
 * connection/open/assistant); changing it also invalidates in-flight picker, stream and
 * crop results and clears a confirmed file still bound to the previous scope. A confirmed
 * file stays available as a reference only while the caller passes it for the current
 * scope, and is cleared through the existing PendingAttachments remove control. Nothing is
 * uploaded, written to disk or sent automatically; no Electron desktopCapturer or IPC bridge
 * is used. A confirmed crop can be enlarged manually for review and explicitly marked as the
 * single in-session comparison reference (a confirmed File only, never the full frame). The
 * marked reference and review URL are dropped with the confirmed file, scope change, removal,
 * external replacement or unmount; nothing is persisted.
 *
 * Interaction reference: rokbot `packages/web-ui/src/components/workspace/SpotlightShell.tsx`
 * (MIT, Copyright (c) 2026 rokbot contributors; see LICENSES.md); LOOM keeps its own dialog,
 * state and draft handoff contract.
 */

type Translate = (chinese: string, ...values: Array<string | number>) => string
type Phase = 'idle' | 'requesting' | 'preview' | 'encoding'
type CaptureNotice = CaptureProblem | null
type ReviewMode = 'current' | 'previous'
type ActiveReview = { mode: ReviewMode; url: string }

type CapturePointer = {
  clientX: number
  clientY: number
  pointerId: number
  button: number
  pointerType: string
  preventDefault(): void
  stopPropagation(): void
}

type DragState =
  | { pointerId: number; mode: 'create'; anchor: { x: number; y: number }; previous: CaptureRect }
  | {
      pointerId: number
      mode: 'move'
      startPoint: { x: number; y: number }
      startRect: CaptureRect
      previous: CaptureRect
    }
  | { pointerId: number; mode: 'resize'; corner: CaptureCorner; startRect: CaptureRect; previous: CaptureRect }

export type QuickCaptureProps = {
  onFile(file: File | null): void
  disabled?: boolean
  file: File | null
  /** Caller-owned scope token (current connection/open/assistant); changes invalidate captures. */
  scope?: unknown
}

function describeCaptureNotice(notice: CaptureNotice, t: Translate): { text: string; error: boolean } | null {
  if (!notice) return null
  switch (notice) {
    case 'denied':
      return { text: t('未获得屏幕录制权限。请在系统设置中允许后重试，或改用系统截图。'), error: true }
    case 'cancelled':
      return { text: t('已取消屏幕选择。'), error: false }
    case 'unsupported':
      return { text: t('当前环境不支持屏幕框选，可改用系统截图后粘贴。'), error: false }
    case 'no-video':
    case 'empty-frame':
    case 'failed':
      return { text: t('截取屏幕画面失败，请重试或改用系统截图。'), error: true }
    case 'unexpected-audio':
      return { text: t('未能获取只含画面的屏幕流，请重试。'), error: true }
    case 'invalid-selection':
      return { text: t('选区太小，请重新框选。'), error: true }
    case 'too-large':
      return {
        text: t('生成的图片超过 {0} MB 上限，请缩小选区后重试。', String(Math.floor(CAPTURE_MAX_FILE_BYTES / (1024 * 1024)))),
        error: true
      }
    case 'encode-failed':
      return { text: t('无法生成选区图片，请重试。'), error: true }
    default:
      return null
  }
}

function previewSize(frame: CaptureFrameSize, availableWidth: number): CaptureFrameSize {
  const maxWidth = Math.min(availableWidth > 0 ? availableWidth : 480, 520)
  const maxHeight = 360
  const scale = Math.min(maxWidth / frame.width, maxHeight / frame.height, 1)
  return {
    width: Math.max(1, Math.round(frame.width * scale)),
    height: Math.max(1, Math.round(frame.height * scale))
  }
}

export function QuickCapture({ onFile, disabled = false, file: confirmedFile, scope }: QuickCaptureProps) {
  const t = useUiText()
  const instructionsId = useId()
  const reviewTitleId = useId()
  const captureAvailable = availableDisplayCapture() !== null

  const [phase, setPhase] = useState<Phase>('idle')
  const [frame, setFrame] = useState<CapturedFrame | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [selection, setSelection] = useState<CaptureRect | null>(null)
  const [notice, setNotice] = useState<CaptureNotice>(null)
  const [stageWidth, setStageWidth] = useState(0)
  // Explicitly marked confirmed crop for manual comparison (at most one, session only).
  const [comparison, setComparison] = useState<File | null>(null)
  const [review, setReview] = useState<ActiveReview | null>(null)
  // Do not show a removed or out-of-scope crop while the parent is clearing its prop.
  const [withdrawn, setWithdrawn] = useState(false)
  const file = withdrawn ? null : confirmedFile
  // PendingAttachments owns thumbnail URLs for the lifetime of the file list.
  const attachments = useMemo(() => file ? [file] : [], [file])

  const frameRef = useRef<CapturedFrame | null>(null)
  const previewUrlRef = useRef<string | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const generationRef = useRef(0)
  const scopeRef = useRef(scope)
  const lastFileRef = useRef(confirmedFile)
  const comparisonRef = useRef<File | null>(null)
  const pendingConfirmRef = useRef<File | null>(null)
  const reviewUrlRef = useRef<string | null>(null)
  const captureRoot = useRef<HTMLDivElement>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<DragState | null>(null)

  // Single release path for the private screenshot, preview URL and any still-live stream.
  const clearPrivate = useCallback(() => {
    generationRef.current++
    const stream = streamRef.current
    streamRef.current = null
    stopMediaStream(stream)
    const heldFrame = frameRef.current
    frameRef.current = null
    if (heldFrame) releaseFrame(heldFrame)
    const heldUrl = previewUrlRef.current
    previewUrlRef.current = null
    if (heldUrl) {
      try {
        URL.revokeObjectURL(heldUrl)
      } catch {
        // Ignore an already revoked preview URL.
      }
    }
    dragRef.current = null
  }, [])

  const releasePreview = useCallback(() => {
    clearPrivate()
    setFrame(null)
    setPreviewUrl(null)
    setSelection(null)
  }, [clearPrivate])

  const releaseReviewUrl = useCallback(() => {
    const heldUrl = reviewUrlRef.current
    reviewUrlRef.current = null
    if (heldUrl) {
      try {
        URL.revokeObjectURL(heldUrl)
      } catch {
        // Ignore an already revoked review URL.
      }
    }
  }, [])

  const closeReview = useCallback(() => {
    releaseReviewUrl()
    setReview(null)
  }, [releaseReviewUrl])

  const forgetReviewMemory = useCallback(() => {
    pendingConfirmRef.current = null
    comparisonRef.current = null
    setComparison(null)
    closeReview()
  }, [closeReview])

  // Dialog close / unmount releases private pixels, review URL and any live stream without setState.
  useLayoutEffect(() => () => {
    clearPrivate()
    releaseReviewUrl()
    comparisonRef.current = null
    pendingConfirmRef.current = null
  }, [clearPrivate, releaseReviewUrl])

  // Account, assistant or dialog scope change: invalidate in-flight picker/stream/crop results
  // before paint, release the unconfirmed preview, and clear a confirmed file still bound to
  // the previous scope through the caller's existing clear path.
  useLayoutEffect(() => {
    if (Object.is(scopeRef.current, scope)) return
    scopeRef.current = scope
    releasePreview()
    forgetReviewMemory()
    setPhase('idle')
    setNotice(null)
    if (file && file === lastFileRef.current) {
      setWithdrawn(true)
      onFile(null)
    }
  }, [scope, file, onFile, releasePreview, forgetReviewMemory])

  // Disabled (busy/closed) releases the unconfirmed preview and closes any review.
  // A confirmed draft (and its explicit comparison mark) stays.
  useLayoutEffect(() => {
    if (!disabled) return
    releasePreview()
    closeReview()
    setPhase('idle')
    setNotice(null)
  }, [disabled, releasePreview, closeReview])

  useLayoutEffect(() => {
    if (lastFileRef.current === confirmedFile) return
    const previous = lastFileRef.current
    lastFileRef.current = confirmedFile
    setWithdrawn(false)
    const confirmedByUs = confirmedFile !== null && pendingConfirmRef.current === confirmedFile
    pendingConfirmRef.current = null
    releasePreview()
    closeReview()
    setPhase('idle')
    // Keep a mark only when this component just confirmed the next crop and the marked
    // File was the immediately previous confirmed one (at most one previous reference).
    // Removal, withdrawal, assistant/file replacement or an external clear forgets it.
    if (!confirmedByUs || comparisonRef.current !== previous) {
      comparisonRef.current = null
      setComparison(null)
    }
  }, [confirmedFile, releasePreview, closeReview])

  // Clicking the picture can leave focus on body. Keep Escape local to this review or that fallback.
  useEffect(() => {
    if (!review || disabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      const target = event.target
      if (target !== document && target !== document.body && !(target instanceof Node && captureRoot.current?.contains(target))) return
      event.preventDefault()
      event.stopPropagation()
      closeReview()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [review, disabled, closeReview])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage || !frame) return
    const measure = () => {
      const rect = stage.getBoundingClientRect()
      const width = rect.width > 0 ? rect.width : stage.clientWidth
      if (Number.isFinite(width) && width > 0) setStageWidth(width)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(stage)
    return () => observer.disconnect()
  }, [frame])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage || !frame) return
    const prevent = (event: TouchEvent) => { event.preventDefault() }
    stage.addEventListener('touchstart', prevent, { passive: false })
    stage.addEventListener('touchmove', prevent, { passive: false })
    return () => {
      stage.removeEventListener('touchstart', prevent)
      stage.removeEventListener('touchmove', prevent)
    }
  }, [frame])

  const startCapture = async () => {
    if (disabled || phase === 'requesting' || phase === 'encoding') return
    const devices = availableDisplayCapture()
    if (!devices) {
      setNotice('unsupported')
      return
    }
    closeReview()
    releasePreview()
    setNotice(null)
    setPhase('requesting')
    const generation = generationRef.current
    let stream: MediaStream | null = null
    let captured: CapturedFrame | null = null
    let objectUrl: string | null = null
    try {
      stream = await requestDisplayStream(devices)
      if (generation !== generationRef.current) {
        stopMediaStream(stream)
        return
      }
      streamRef.current = stream
      try {
        captured = await captureSingleFrame(stream)
      } finally {
        if (streamRef.current === stream) streamRef.current = null
      }
      if (generation !== generationRef.current) {
        releaseFrame(captured)
        return
      }
      const blob = await canvasToPngBlob(captured.canvas)
      if (generation !== generationRef.current) {
        releaseFrame(captured)
        return
      }
      objectUrl = URL.createObjectURL(blob)
      if (generation !== generationRef.current) {
        URL.revokeObjectURL(objectUrl)
        releaseFrame(captured)
        return
      }
      frameRef.current = captured
      previewUrlRef.current = objectUrl
      const ownedFrame = captured
      const ownedUrl = objectUrl
      captured = null
      objectUrl = null
      setFrame(ownedFrame)
      setPreviewUrl(ownedUrl)
      setSelection(fullSelection(ownedFrame))
      setPhase('preview')
    } catch (error) {
      if (streamRef.current === stream) {
        streamRef.current = null
        stopMediaStream(stream)
      }
      if (objectUrl) {
        try {
          URL.revokeObjectURL(objectUrl)
        } catch {
          // Ignore an already revoked preview URL.
        }
      }
      if (captured) releaseFrame(captured)
      if (generation !== generationRef.current) return
      setPhase('idle')
      setNotice(captureProblem(error))
    }
  }

  const cancelPreview = () => {
    if (disabled) return
    releasePreview()
    setPhase('idle')
    setNotice(null)
  }

  const selectAll = () => {
    if (disabled || !frame || phase === 'encoding') return
    setSelection(fullSelection(frame))
  }

  const confirmSelection = async () => {
    if (disabled || phase !== 'preview' || !frame || !selection || !frameRef.current) return
    if (!isUsableSelection(selection, frame)) {
      setNotice('invalid-selection')
      return
    }
    const generation = generationRef.current
    const currentFrame = frameRef.current
    setPhase('encoding')
    setNotice(null)
    try {
      const nextFile = await cropFrameToFile(currentFrame, selection)
      // Scope/disabled/file changes and unmount bump the generation; a late crop cannot cross.
      if (generation !== generationRef.current) return
      pendingConfirmRef.current = file && comparisonRef.current === file ? nextFile : null
      releasePreview()
      setPhase('idle')
      onFile(nextFile)
    } catch (error) {
      if (generation !== generationRef.current) return
      releasePreview()
      setPhase('idle')
      setNotice(captureProblem(error))
    }
  }

  const pointFromPointer = (event: { clientX: number; clientY: number }, size: CaptureFrameSize) => {
    const svg = svgRef.current
    if (!svg) return null
    return clientPointToImagePoint(event.clientX, event.clientY, svg.getBoundingClientRect(), size)
  }

  const beginPointer = (event: CapturePointer, mode: 'create' | 'move' | 'resize', corner?: CaptureCorner) => {
    if (disabled || phase !== 'preview' || !frame || !selection) return
    if (event.button !== 0 && event.pointerType !== 'touch') return
    const point = pointFromPointer(event, frame)
    if (!point) return
    if (mode !== 'create') event.stopPropagation()
    event.preventDefault()
    const svg = svgRef.current
    try { svg?.focus?.({ preventScroll: true }) } catch { /* ignore */ }
    try { svg?.setPointerCapture?.(event.pointerId) } catch { /* ignore */ }
    if (mode === 'create') {
      dragRef.current = { pointerId: event.pointerId, mode: 'create', anchor: point, previous: selection }
      return
    }
    if (mode === 'move') {
      dragRef.current = {
        pointerId: event.pointerId,
        mode: 'move',
        startPoint: point,
        startRect: selection,
        previous: selection
      }
      return
    }
    if (corner) {
      dragRef.current = {
        pointerId: event.pointerId,
        mode: 'resize',
        corner,
        startRect: selection,
        previous: selection
      }
    }
  }

  const handlePointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId || !frame) return
    const point = pointFromPointer(event, frame)
    if (!point) return
    event.preventDefault()
    if (drag.mode === 'create') {
      setSelection(dragSelection(drag.anchor, point, frame))
    } else if (drag.mode === 'move') {
      setSelection(moveSelection(drag.startRect, point.x - drag.startPoint.x, point.y - drag.startPoint.y, frame))
    } else {
      setSelection(resizeSelection(drag.startRect, drag.corner, point, frame))
    }
  }

  const endPointer = (event: { pointerId: number }, cancelled: boolean) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    const svg = svgRef.current
    try {
      if (svg?.hasPointerCapture?.(event.pointerId)) svg.releasePointerCapture(event.pointerId)
    } catch {
      // Ignore lost capture.
    }
    if (!frame) return
    if (cancelled) {
      setSelection(drag.previous)
      return
    }
    if (drag.mode === 'create') {
      setSelection(current => current && isUsableSelection(current, frame) ? current : drag.previous)
    }
  }

  const handleSelectionKeyDown = (event: ReactKeyboardEvent<SVGSVGElement>) => {
    if (disabled || phase !== 'preview' || !frame || !selection) return
    const native = event.nativeEvent
    if (native.isComposing || native.keyCode === 229) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight'
      && event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    const step = keyboardStep(frame)
    const resize = event.shiftKey
    setSelection(current => current
      ? nudgeSelection(current, frame, event.key, resize, step)
      : current)
  }

  const toggleComparison = () => {
    if (disabled || !file) return
    if (comparisonRef.current === file) { forgetReviewMemory(); return }
    closeReview()
    comparisonRef.current = file
    setComparison(file)
  }

  const openReview = (mode: ReviewMode) => {
    if (disabled || !file) return
    const target = mode === 'current' ? file : comparisonRef.current
    if (!target || (mode === 'previous' && target === file)) return
    closeReview()
    if (typeof URL.createObjectURL !== 'function') return
    let url: string
    try {
      url = URL.createObjectURL(target)
    } catch {
      return
    }
    reviewUrlRef.current = url
    setReview({ mode, url })
  }

  const clearComparison = () => {
    if (!disabled) forgetReviewMemory()
  }

  const noticeView = describeCaptureNotice(notice, t)
  const reviewTarget = review ? (review.mode === 'current' ? file : comparison) : null
  const display = frame ? previewSize(frame, stageWidth) : null
  const safeSelection = frame && selection ? clampSelection(selection, frame) : null
  const exported = frame && safeSelection ? exportSelection(safeSelection, frame) : null
  const canConfirm = !disabled
    && phase === 'preview'
    && frame !== null
    && safeSelection !== null
    && isUsableSelection(safeSelection, frame)
  const handleRadius = frame && display
    ? Math.max(3, Math.round(Math.min(frame.width, frame.height) * 0.008))
    : 4
  const handleHitRadius = frame && display
    ? Math.max(handleRadius * 2, Math.round(22 * (frame.width / Math.max(1, display.width))))
    : 8
  const dimRects = frame && safeSelection
    ? [
        { x: 0, y: 0, width: frame.width, height: safeSelection.y },
        { x: 0, y: safeSelection.y, width: safeSelection.x, height: safeSelection.height },
        {
          x: safeSelection.x + safeSelection.width,
          y: safeSelection.y,
          width: frame.width - (safeSelection.x + safeSelection.width),
          height: safeSelection.height
        },
        {
          x: 0,
          y: safeSelection.y + safeSelection.height,
          width: frame.width,
          height: frame.height - (safeSelection.y + safeSelection.height)
        }
      ].filter(rect => rect.width > 0 && rect.height > 0)
    : []
  const corners: Array<{ corner: CaptureCorner; cx: number; cy: number }> = safeSelection
    ? [
        { corner: 'nw', cx: safeSelection.x, cy: safeSelection.y },
        { corner: 'ne', cx: safeSelection.x + safeSelection.width, cy: safeSelection.y },
        { corner: 'sw', cx: safeSelection.x, cy: safeSelection.y + safeSelection.height },
        { corner: 'se', cx: safeSelection.x + safeSelection.width, cy: safeSelection.y + safeSelection.height }
      ]
    : []

  return <div ref={captureRoot} data-testid="quick-capture">
    {file && <div data-testid="quick-capture-confirmed">
      <p className="ln-computer-target-hint" data-testid="quick-capture-keep-hint">
        {t('仅使用这张已确认的截图。移除附件即可清除，交给助手时只加入新对话草稿。')}
      </p>
      <PendingAttachments files={attachments} onRemove={() => {
        if (disabled) return
        setWithdrawn(true)
        forgetReviewMemory()
        releasePreview()
        setPhase('idle')
        onFile(null)
      }}/>
    </div>}
    {file && phase === 'idle' && <div className="ln-form-actions" data-testid="quick-capture-review-controls">
      <button type="button" className="ln-action" data-testid="quick-capture-open-review"
        disabled={disabled} aria-pressed={review?.mode === 'current'} onClick={() => openReview('current')}>{t('看大图复核')}</button>
      <button type="button" className="ln-action" data-testid="quick-capture-toggle-comparison"
        disabled={disabled} aria-pressed={comparison === file} onClick={toggleComparison}>
        {comparison === file ? t('取消对照标记') : t('标记为对照图')}
      </button>
      {comparison && comparison !== file && <>
        <button type="button" className="ln-action" data-testid="quick-capture-open-previous"
          disabled={disabled} aria-pressed={review?.mode === 'previous'} onClick={() => openReview('previous')}>{t('看上次确认图')}</button>
        <button type="button" className="ln-action" data-testid="quick-capture-forget-previous"
          disabled={disabled} onClick={clearComparison}>{t('清除对照图')}</button>
      </>}
    </div>}
    {frame && previewUrl && safeSelection && display
      ? <section aria-label={t('框选屏幕区域')} data-testid="quick-capture-preview-section">
          <div ref={stageRef} className="ln-computer-picture" data-testid="quick-capture-stage">
            <svg ref={svgRef} data-testid="quick-capture-preview"
              width={display.width} height={display.height}
              viewBox={`0 0 ${frame.width} ${frame.height}`}
              role="group" tabIndex={disabled ? -1 : 0}
              aria-label={t('屏幕截图预览，拖动框选区域')}
              aria-describedby={instructionsId}
              aria-disabled={disabled || phase === 'encoding'}
              onPointerDown={event => beginPointer(event, 'create')}
              onPointerMove={handlePointerMove}
              onPointerUp={event => endPointer(event, false)}
              onPointerCancel={event => endPointer(event, true)}
              onLostPointerCapture={event => endPointer(event, true)}
              onKeyDown={handleSelectionKeyDown}>
              <image href={previewUrl} x={0} y={0} width={frame.width} height={frame.height}
                pointerEvents="none" preserveAspectRatio="none"/>
              {dimRects.map((rect, index) => <rect key={index} x={rect.x} y={rect.y}
                width={rect.width} height={rect.height} fill="#000" fillOpacity={0.45}
                pointerEvents="none"/>)}
              <rect data-testid="quick-capture-selection"
                x={safeSelection.x} y={safeSelection.y}
                width={safeSelection.width} height={safeSelection.height}
                fill="none" stroke="currentColor" strokeWidth={2}
                vectorEffect="non-scaling-stroke" pointerEvents="all"
                onPointerDown={event => beginPointer(event, 'move')}/>
              {corners.map(({ corner, cx, cy }) => <g key={corner}>
                <circle data-testid={`quick-capture-handle-${corner}`}
                  cx={cx} cy={cy} r={handleHitRadius} fill="transparent"
                  pointerEvents="all"
                  onPointerDown={event => beginPointer(event, 'resize', corner)}/>
                <circle cx={cx} cy={cy} r={handleRadius} fill="currentColor"
                  pointerEvents="none"/>
              </g>)}
            </svg>
          </div>
          <p id={instructionsId} className="ln-computer-target-hint">
            {t('拖动框选区域；拖动选区可移动，拖动四角可缩放。方向键移动，Shift+方向键缩放，取消按钮放弃。')}
          </p>
          {exported && <p className="ln-sr-only" role="status" aria-live="polite">
            {t('已选 {0}×{1} 像素', String(exported.width), String(exported.height))}
          </p>}
          <div className="ln-form-actions">
            <button type="button" className="ln-action" data-testid="quick-capture-cancel"
              disabled={disabled} onClick={cancelPreview}>{t('取消')}</button>
            <button type="button" className="ln-action" data-testid="quick-capture-select-all"
              disabled={disabled || phase === 'encoding'} onClick={selectAll}>{t('全选')}</button>
            <button type="button" className="ln-action is-primary" data-testid="quick-capture-confirm"
              disabled={!canConfirm} onClick={() => { void confirmSelection() }}>
              {phase === 'encoding' ? t('正在生成…') : t('确认框选')}
            </button>
          </div>
        </section>
      : captureAvailable
        ? <div className="ln-computer-target">
            <button type="button" className="ln-action" data-testid="quick-capture-start"
              disabled={disabled || phase === 'requesting'}
              onClick={() => { void startCapture() }}>
              <Icon name="image" size={15}/>
              <span>{phase === 'requesting' ? t('正在选择屏幕…') : t('框选屏幕')}</span>
            </button>
            {phase === 'requesting' && <>
              <span role="status">{t('请在系统窗口中选择要截取的屏幕。')}</span>
              <button type="button" className="ln-action" onClick={cancelPreview}>{t('取消')}</button>
            </>}
          </div>
        : notice !== 'unsupported'
          ? <p className="ln-computer-target-hint" data-testid="quick-capture-unsupported">
              {t('当前环境不支持屏幕框选，可改用系统截图后粘贴。')}
            </p>
          : null}
    {noticeView && <FormMessage error={noticeView.error}>{noticeView.text}</FormMessage>}
    {review && reviewTarget && !disabled && <section role="dialog" aria-labelledby={reviewTitleId}
      data-testid="quick-capture-review-dialog">
      <div className="ln-computer-picture">
        <img data-testid="quick-capture-review-image" src={review.url} alt={t('已确认截图：{0}', reviewTarget.name)}/>
      </div>
      <p id={reviewTitleId} className="ln-computer-target-hint">{reviewTarget.name}</p>
      <div className="ln-form-actions">
        <button type="button" className="ln-action" autoFocus
          data-testid="quick-capture-review-close" aria-label={t('关闭图片预览')} onClick={closeReview}>
          <Icon name="close" size={14}/>{t('关闭图片预览')}
        </button>
      </div>
    </section>}
  </div>
}
