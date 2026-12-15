import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type WheelEvent
} from 'react'
import type { MemberAvatarCrop } from '@contracts'
import {
  avatarCropSizeFromZoomPercent,
  avatarCropSourceResolution,
  avatarCropToStageTransform,
  avatarCropZoomPercent,
  clampAvatarCrop,
  defaultAvatarCrop,
  isAvatarCropLowResolution,
  moveAvatarCropFromStageDrag,
  nudgeAvatarCrop,
  resizeAvatarCrop
} from './member-avatar-crop'
import { UiText, uiAttribute } from './interface-language'

export type MemberAvatarCropperProps = {
  sourceUrl: string
  sourceWidth: number
  sourceHeight: number
  value: MemberAvatarCrop
  onChange(next: MemberAvatarCrop): void
  disabled?: boolean
  compact?: boolean
  onRotateLeft?(): void
  onRotateRight?(): void
  onReset?(): void
  canRotate?: boolean
}

const PREVIEW_SIZES = [32, 44, 64] as const
const INITIAL_STAGE_SIZE = 320

export function MemberAvatarCropper({
  sourceUrl,
  sourceWidth,
  sourceHeight,
  value,
  onChange,
  disabled = false,
  onRotateLeft,
  onRotateRight,
  onReset,
  canRotate = true,
  compact = false
}: MemberAvatarCropperProps): React.JSX.Element {
  const stageRef = useRef<HTMLDivElement | null>(null)
  const drag = useRef<{ pointerId: number; x: number; y: number; crop: MemberAvatarCrop } | null>(null)
  const frame = useRef<number | null>(null)
  const commit = useRef(onChange)
  const [dragging, setDragging] = useState(false)
  const instructionsId = useId()
  const [stageSize, setStageSize] = useState(INITIAL_STAGE_SIZE)
  const crop = useMemo(
    () => clampAvatarCrop(value, sourceWidth, sourceHeight),
    [sourceHeight, sourceWidth, value]
  )
  const transform = useMemo(
    () => avatarCropToStageTransform(crop, sourceWidth, sourceHeight, stageSize),
    [crop, sourceHeight, sourceWidth, stageSize]
  )
  const cropResolution = avatarCropSourceResolution(crop, sourceWidth, sourceHeight)
  const lowResolution = isAvatarCropLowResolution(crop, sourceWidth, sourceHeight)
  const zoomProgress = avatarCropZoomPercent(crop)
  const displayedZoomPercent = compact ? Math.round(100 / crop.size) : zoomProgress

  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const measure = (): void => {
      const next = stage.getBoundingClientRect().width
      if (Number.isFinite(next) && next > 0) setStageSize(next)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(stage)
    return () => observer.disconnect()
  }, [])

  // Keep every pointer delta but publish at most one crop per frame.
  useLayoutEffect(() => {
    commit.current = onChange
    if (drag.current && frame.current === null) drag.current.crop = crop
  }, [crop, onChange])

  const flushDrag = useCallback(() => {
    if (frame.current === null) return
    cancelAnimationFrame(frame.current)
    frame.current = null
    if (drag.current) commit.current(drag.current.crop)
  }, [])

  const endDrag = useCallback(() => {
    flushDrag()
    drag.current = null
    setDragging(false)
  }, [flushDrag])

  useLayoutEffect(() => {
    window.addEventListener('blur', endDrag)
    return () => {
      window.removeEventListener('blur', endDrag)
      flushDrag()
      drag.current = null
    }
  }, [endDrag, flushDrag])

  const beginDrag = (event: PointerEvent<HTMLDivElement>): void => {
    if (disabled || drag.current) return
    event.currentTarget.focus()
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragging(true)
    drag.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, crop }
  }

  const continueDrag = (event: PointerEvent<HTMLDivElement>): void => {
    const current = drag.current
    if (disabled || !current || current.pointerId !== event.pointerId) return
    const deltaX = event.clientX - current.x
    const deltaY = event.clientY - current.y
    current.x = event.clientX
    current.y = event.clientY
    current.crop = moveAvatarCropFromStageDrag(current.crop, deltaX, deltaY, sourceWidth, sourceHeight, stageSize)
    frame.current ??= requestAnimationFrame(flushDrag)
  }

  const finishDrag = (event: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointerId === event.pointerId) endDrag()
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const changeZoom = (percent: number): void => {
    onChange(
      resizeAvatarCrop(
        crop,
        avatarCropSizeFromZoomPercent(percent),
        sourceWidth,
        sourceHeight
      )
    )
  }

  const wheelZoom = (event: WheelEvent<HTMLDivElement>): void => {
    if (disabled) return
    event.preventDefault()
    const multiplier = Math.exp(event.deltaY * 0.0012)
    const base = drag.current?.crop ?? crop
    flushDrag()
    onChange(
      resizeAvatarCrop(
        base,
        base.size * multiplier,
        sourceWidth,
        sourceHeight
      )
    )
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (disabled) return
    const step = event.shiftKey ? 0.04 : 0.01
    let deltaX = 0
    let deltaY = 0
    if (event.key === 'ArrowLeft') deltaX = -step
    else if (event.key === 'ArrowRight') deltaX = step
    else if (event.key === 'ArrowUp') deltaY = -step
    else if (event.key === 'ArrowDown') deltaY = step
    else return
    event.preventDefault()
    flushDrag()
    onChange(
      nudgeAvatarCrop(drag.current?.crop ?? crop, deltaX, deltaY, sourceWidth, sourceHeight)
    )
  }

  return (
    <section className="avatar-crop-editor" aria-label={uiAttribute("调整头像裁切")}>
      <div
        ref={stageRef}
        className="avatar-crop-stage"
        data-dragging={dragging || undefined}
        tabIndex={disabled ? -1 : 0}
        aria-label={uiAttribute("头像裁切。拖动图片调整位置，使用方向键微调；按住 Shift 可加速。")}
        aria-describedby={instructionsId}
        aria-disabled={disabled}
        onPointerDown={beginDrag}
        onPointerMove={continueDrag}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onLostPointerCapture={finishDrag}
        onWheel={wheelZoom}
        onKeyDown={handleKeyDown}
      >
        <img
          src={sourceUrl}
          alt=""
          draggable={false}
          style={{
            width: sourceWidth,
            height: sourceHeight,
            transformOrigin: '0 0',
            transform: `translate(${transform.translateX}px, ${transform.translateY}px) scale(${transform.scale})`
          }}
        />
        <span className="avatar-crop-safe-area" aria-hidden="true" />
        <span className="avatar-crop-frame" aria-hidden="true" />
        <span className="ln-crop-thirds" aria-hidden="true" />
      </div>
      <p id={instructionsId} className="avatar-crop-instructions"><UiText zh={"拖动调整位置，方向键微调。"} /></p>

      <div className="avatar-crop-controls">
        <label className="avatar-crop-zoom">
          <span><UiText zh={"缩放"} /></span>
          <input
            type="range"
            min="0"
            max="100"
            value={zoomProgress}
            disabled={disabled}
            aria-label={uiAttribute("头像放大倍率")}
            aria-valuetext={uiAttribute("{0}% 放大", String(displayedZoomPercent))}
            onChange={(event) => changeZoom(Number(event.target.value))}
          />
          <output>{displayedZoomPercent}%</output>
        </label>
        {onRotateLeft && onRotateRight && <>
          <button className="ln-action" type="button" disabled={disabled || !canRotate} onClick={onRotateLeft}>
            <UiText zh="左转 90°" />
          </button>
          <button className="ln-action" type="button" disabled={disabled || !canRotate} onClick={onRotateRight}>
            <UiText zh="右转 90°" />
          </button>
        </>}
        <button
          className={onReset ? 'ln-action' : 'quiet-button compact'}
          type="button"
          disabled={disabled}
          onClick={onReset ?? (() => onChange(compact ? clampAvatarCrop({ centerX: .5, centerY: .5, size: 1 }, sourceWidth, sourceHeight) : defaultAvatarCrop(sourceWidth, sourceHeight)))}
        ><UiText zh={"重置"} /></button>
      </div>

      {compact ? <div className="avatar-cut-nudge" aria-label={uiAttribute('微调位置')}>
        {([
          [uiAttribute('向左'), -.02, 0, 180], [uiAttribute('向上'), 0, -.02, -90],
          [uiAttribute('向下'), 0, .02, 90], [uiAttribute('向右'), .02, 0, 0]
        ] as [string, number, number, number][]).map(([label, x, y, rotation]) => (
          <button key={label} className="quiet-button compact" type="button" aria-label={label} disabled={disabled}
            onClick={() => onChange(nudgeAvatarCrop(crop, x, y, sourceWidth, sourceHeight))}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 12h14m-6-6 6 6-6 6" transform={`rotate(${rotation} 12 12)`}/>
            </svg>
          </button>
        ))}
      </div> : <>
      <div className="avatar-crop-previews" aria-label={uiAttribute("小头像实际尺寸预览")}>
        {PREVIEW_SIZES.map((size) => (
          <AvatarCropPreview
            key={size}
            size={size}
            sourceUrl={sourceUrl}
            sourceWidth={sourceWidth}
            sourceHeight={sourceHeight}
            crop={crop}
          />
        ))}
      </div>

      {lowResolution && <p className="avatar-crop-quality attention">
        {uiAttribute('当前选区只有 {0}px，缩小一点更清晰。', cropResolution)}
      </p>}
      </>}

    </section>
  )
}

function AvatarCropPreview({
  size,
  sourceUrl,
  sourceWidth,
  sourceHeight,
  crop
}: {
  size: number
  sourceUrl: string
  sourceWidth: number
  sourceHeight: number
  crop: MemberAvatarCrop
}): React.JSX.Element {
  const transform = avatarCropToStageTransform(
    crop,
    sourceWidth,
    sourceHeight,
    size
  )
  return (
    <figure>
      <span
        className="avatar-crop-preview"
        style={{
          width: size,
          height: size,
          borderRadius: '50%'
        }}
      >
        <img
          src={sourceUrl}
          alt=""
          draggable={false}
          style={{
            width: sourceWidth,
            height: sourceHeight,
            transformOrigin: '0 0',
            transform: `translate(${transform.translateX}px, ${transform.translateY}px) scale(${transform.scale})`
          }}
        />
      </span>
      <figcaption>{size}px</figcaption>
    </figure>
  )
}
