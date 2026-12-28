import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { uiAttribute } from '../interface-language'
import {
  ARTIFACT_ANNOTATION_MIN_SIZE,
  artifactAnnotationQuote,
  normalizeArtifactPoint,
  normalizeArtifactRegion,
  type ArtifactQuote,
  type ArtifactQuotePoint,
  type ArtifactQuoteRegion
} from './artifact-quote'

export type ArtifactAnnotationKind = 'image'

export type ArtifactAnnotationDraft = {
  anchor: ArtifactQuotePoint
  region?: ArtifactQuoteRegion
  comment: string
}

export type ArtifactAnnotationProps = {
  /** 兼容旧调用；首批只在真实静态图片上启用，HTML 不进入精确区域批注。 */
  kind?: ArtifactAnnotationKind
  artifactId: string
  version: number
  sha256?: string
  file: string
  onQuote(quote: ArtifactQuote): void
  onCancel?(): void
}

type DragState = {
  pointerId: number
  startX: number
  startY: number
  origin: ArtifactQuotePoint
  current: ArtifactQuotePoint
  box: ArtifactQuoteRegion | null
}

type Plane = {
  target: Element | null
  src: string
  hostLeft: number
  hostTop: number
  hostWidth: number
  hostHeight: number
  targetLeft: number
  targetTop: number
  targetWidth: number
  targetHeight: number
}

export const ARTIFACT_ANNOTATION_DRAG_THRESHOLD = 12

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))
const validRect = (rect: { width: number; height: number }): boolean =>
  Number.isFinite(rect.width) && Number.isFinite(rect.height) && rect.width > 0 && rect.height > 0

/** 指针位置 → 归一化 0–100 锚点；越界夹回边界，非有限数落在原点。 */
export function annotationPointFromClient(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number
): ArtifactQuotePoint {
  const x = ((clientX - rect.left) / Math.max(1, rect.width)) * 100
  const y = ((clientY - rect.top) / Math.max(1, rect.height)) * 100
  return normalizeArtifactPoint({ x, y }) ?? { x: 0, y: 0 }
}

/** 拖选起点/终点 → 归一化区域；小于最小边长返回 null（按图钉处理）。 */
export function annotationRegionFromPoints(origin: ArtifactQuotePoint, current: ArtifactQuotePoint): ArtifactQuoteRegion | null {
  const region = normalizeArtifactRegion({
    x: Math.min(origin.x, current.x),
    y: Math.min(origin.y, current.y),
    width: Math.abs(current.x - origin.x),
    height: Math.abs(current.y - origin.y)
  })
  if (!region || region.width < ARTIFACT_ANNOTATION_MIN_SIZE || region.height < ARTIFACT_ANNOTATION_MIN_SIZE) return null
  return region
}

/** 键盘创建区域时的默认居中框，始终夹在 0–100 内。 */
export function centeredAnnotationRegion(anchor: ArtifactQuotePoint, width = 20, height = 20): ArtifactQuoteRegion {
  const w = clamp(width, ARTIFACT_ANNOTATION_MIN_SIZE, 100)
  const h = clamp(height, ARTIFACT_ANNOTATION_MIN_SIZE, 100)
  return normalizeArtifactRegion({ x: anchor.x - w / 2, y: anchor.y - h / 2, width: w, height: h })
    ?? { x: 0, y: 0, width: w, height: h }
}

/** 键盘方向键移动：图钉移动锚点，区域整体移动并保持尺寸不越界。 */
export function moveAnnotationDraft(draft: ArtifactAnnotationDraft, dx: number, dy: number): ArtifactAnnotationDraft {
  if (draft.region) {
    const region = normalizeArtifactRegion({
      x: draft.region.x + dx,
      y: draft.region.y + dy,
      width: draft.region.width,
      height: draft.region.height
    })
    if (!region) return draft
    return {
      ...draft,
      region,
      anchor: normalizeArtifactPoint({ x: region.x + region.width / 2, y: region.y + region.height / 2 }) ?? draft.anchor
    }
  }
  return {
    ...draft,
    anchor: normalizeArtifactPoint({ x: draft.anchor.x + dx, y: draft.anchor.y + dy }) ?? draft.anchor
  }
}

/** 键盘缩放区域：只改宽高，保持左上角并夹在边界与最小尺寸之间。 */
export function resizeAnnotationDraft(draft: ArtifactAnnotationDraft, dWidth: number, dHeight: number): ArtifactAnnotationDraft {
  if (!draft.region) return draft
  const width = Math.max(ARTIFACT_ANNOTATION_MIN_SIZE, Math.min(100 - draft.region.x, draft.region.width + dWidth))
  const height = Math.max(ARTIFACT_ANNOTATION_MIN_SIZE, Math.min(100 - draft.region.y, draft.region.height + dHeight))
  const region = normalizeArtifactRegion({ x: draft.region.x, y: draft.region.y, width, height })
  if (!region) return draft
  return {
    ...draft,
    region,
    anchor: normalizeArtifactPoint({ x: region.x + region.width / 2, y: region.y + region.height / 2 }) ?? draft.anchor
  }
}

function capturePointer(element: Element, pointerId: number): boolean {
  try {
    ;(element as HTMLElement).setPointerCapture(pointerId)
    return true
  } catch {
    return false
  }
}

function releasePointer(element: Element, pointerId: number): void {
  try {
    const target = element as HTMLElement
    if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId)
  } catch {
    /* already released */
  }
}

function samePlane(a: Plane, b: Plane): boolean {
  return a.target === b.target
    && a.src === b.src
    && a.hostLeft === b.hostLeft && a.hostTop === b.hostTop
    && a.hostWidth === b.hostWidth && a.hostHeight === b.hostHeight
    && a.targetLeft === b.targetLeft && a.targetTop === b.targetTop
    && a.targetWidth === b.targetWidth && a.targetHeight === b.targetHeight
}

/**
 * 成果静态图片上的精确批注叠层：测量真实 img 的 DOM 尺寸/位置并在确认前复核，
 * 不把 iframe 外框当作 HTML 元素坐标。留言与图钉/区域只经「引用到聊天」交给 onQuote，
 * 不自动发送；取消、Escape、pointercancel 与失焦捕获都不污染已确认草稿。
 */
export function ArtifactAnnotation({ artifactId, version, sha256, file, onQuote, onCancel }: ArtifactAnnotationProps): React.JSX.Element {
  const [draft, setDraft] = useState<ArtifactAnnotationDraft | null>(null)
  const [dragBox, setDragBox] = useState<ArtifactQuoteRegion | null>(null)
  const [plane, setPlane] = useState<Plane | null>(null)
  const [hint, setHint] = useState('')
  const [draftSerial, setDraftSerial] = useState(0)
  const overlayRef = useRef<HTMLDivElement>(null)
  const planeRef = useRef<Plane | null>(null)
  const draftPlane = useRef<Plane | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const keyboardPointRef = useRef<ArtifactQuotePoint>({ x: 50, y: 50 })
  const commentRef = useRef<HTMLTextAreaElement>(null)

  const measure = (): Plane | null => {
    const overlay = overlayRef.current
    if (!overlay) return null
    const hostRect = overlay.getBoundingClientRect()
    if (!validRect(hostRect)) return null
    const image = overlay.parentElement?.querySelector<HTMLImageElement>('img.ln-artifact-image') ?? null
    if (!image || !image.complete || !image.naturalWidth || !image.naturalHeight) return null
    const targetRect = image.getBoundingClientRect()
    if (!validRect(targetRect)) return null
    return {
      target: image,
      src: image.currentSrc || image.src || '',
      hostLeft: hostRect.left, hostTop: hostRect.top, hostWidth: hostRect.width, hostHeight: hostRect.height,
      targetLeft: targetRect.left, targetTop: targetRect.top, targetWidth: targetRect.width, targetHeight: targetRect.height
    }
  }

  // 切版本、换文件/内容或图片 DOM 尺寸变化都立即清空旧草稿与旧平面。
  useEffect(() => {
    dragRef.current = null
    draftPlane.current = null
    keyboardPointRef.current = { x: 50, y: 50 }
    planeRef.current = null
    setPlane(null)
    setDraft(null)
    setDragBox(null)
    setDraftSerial(0)
    const initial = measure()
    if (initial) {
      planeRef.current = initial
      setPlane(initial)
      setHint('')
    } else {
      setHint(uiAttribute('预览尚未就绪。'))
    }
    const image = overlayRef.current?.parentElement?.querySelector<HTMLImageElement>('img.ln-artifact-image') ?? null
    if (!image) return
    const onLoad = (): void => {
      const next = measure()
      const current = planeRef.current
      const changed = current !== null && (next === null || !samePlane(current, next))
      if (changed) {
        dragRef.current = null
        draftPlane.current = null
        planeRef.current = next
        setPlane(next)
        setDragBox(null)
        setDraft(null)
        setDraftSerial(0)
        setHint(next ? uiAttribute('预览已变化，请重新框选。') : uiAttribute('预览尚未就绪。'))
        return
      }
      if (next) {
        planeRef.current = next
        setPlane(next)
        setHint('')
      }
    }
    image.addEventListener('load', onLoad)
    return () => image.removeEventListener('load', onLoad)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [artifactId, version, sha256, file])

  useEffect(() => {
    if (draftSerial === 0) return
    const field = commentRef.current
    if (!field) return
    try {
      field.focus({ preventScroll: true })
    } catch {
      field.focus()
    }
  }, [draftSerial])

  const fresh = (): Plane | null => {
    const next = measure()
    if (!next) {
      dragRef.current = null
      draftPlane.current = null
      planeRef.current = null
      setPlane(null)
      setDragBox(null)
      setDraft(null)
      setDraftSerial(0)
      setHint(uiAttribute('预览尚未就绪。'))
      return null
    }
    const current = planeRef.current
    if (current && !samePlane(current, next)) {
      dragRef.current = null
      draftPlane.current = null
      planeRef.current = next
      setPlane(next)
      setDragBox(null)
      setDraft(null)
      setDraftSerial(0)
      setHint(uiAttribute('预览已变化，请重新框选。'))
      return null
    }
    if (!current) {
      planeRef.current = next
      setPlane(next)
    }
    setHint('')
    return next
  }

  const openDraft = (next: ArtifactAnnotationDraft, current: Plane): void => {
    draftPlane.current = current
    keyboardPointRef.current = next.anchor
    setDraft(next)
    setDraftSerial(value => value + 1)
  }

  const cancel = (): void => {
    dragRef.current = null
    draftPlane.current = null
    setDragBox(null)
    setDraft(null)
    setHint('')
    onCancel?.()
  }

  const confirm = (): void => {
    if (!draft || dragRef.current) return
    const current = fresh()
    if (!current || !draftPlane.current || !samePlane(current, draftPlane.current)) return
    const quote = artifactAnnotationQuote({
      artifactId, version, file,
      text: draft.comment,
      anchor: draft.anchor,
      region: draft.region ?? null
    })
    if (!quote) return
    dragRef.current = null
    draftPlane.current = null
    setDragBox(null)
    setDraft(null)
    onQuote(quote)
  }

  const pointOf = (current: Plane, clientX: number, clientY: number): ArtifactQuotePoint =>
    annotationPointFromClient({
      left: current.targetLeft, top: current.targetTop, width: current.targetWidth, height: current.targetHeight
    }, clientX, clientY)

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (typeof event.button === 'number' && event.button !== 0) return
    // 同一时间只跟踪一根手指/一个指针；第二根手指落下时不覆盖当前手势。
    if (dragRef.current !== null) return
    const target = event.target
    if (target instanceof Element && target.closest('[data-ann-interactive="true"]')) return
    event.preventDefault()
    event.stopPropagation()
    const current = fresh()
    if (!current) return
    const surface = event.currentTarget
    try {
      surface.focus({ preventScroll: true })
    } catch {
      surface.focus()
    }
    // 捕获失败直接放弃本次按下，绝不留下半条拖拽或旧框。
    if (!capturePointer(surface, event.pointerId)) return
    const origin = pointOf(current, event.clientX, event.clientY)
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin,
      current: origin,
      box: null
    }
    setDragBox(null)
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault()
    const current = fresh()
    if (!current) return
    const point = pointOf(current, event.clientX, event.clientY)
    drag.current = point
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < ARTIFACT_ANNOTATION_DRAG_THRESHOLD) {
      drag.box = null
      setDragBox(null)
      return
    }
    const box = annotationRegionFromPoints(drag.origin, point)
    drag.box = box
    setDragBox(box)
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.preventDefault()
    event.stopPropagation()
    const current = fresh()
    const surface = event.currentTarget
    // 先清活动拖拽再释放捕获：正常抬手后的 lostpointercapture 不得清掉已确认草稿。
    dragRef.current = null
    releasePointer(surface, event.pointerId)
    if (!current) return
    const point = pointOf(current, event.clientX, event.clientY)
    const moved = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= ARTIFACT_ANNOTATION_DRAG_THRESHOLD
    // 以抬手点定框：拖动后又回到原点时回落为图钉，不提交旧中间框。
    const box = moved ? annotationRegionFromPoints(drag.origin, point) : null
    setDragBox(null)
    if (box) {
      const anchor = normalizeArtifactPoint({ x: box.x + box.width / 2, y: box.y + box.height / 2 }) ?? drag.origin
      openDraft({ anchor, region: box, comment: '' }, current)
    } else {
      openDraft({ anchor: drag.origin, comment: '' }, current)
    }
  }

  const onPointerCancel = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragBox(null)
    releasePointer(event.currentTarget, event.pointerId)
  }

  const onLostPointerCapture = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    setDragBox(null)
  }

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      cancel()
      return
    }
    if (event.target !== event.currentTarget) return
    const step = event.shiftKey ? 5 : 1
    if (!draft) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        const current = fresh()
        if (!current) return
        const point = keyboardPointRef.current
        if (event.shiftKey) {
          const region = centeredAnnotationRegion(point)
          const anchor = normalizeArtifactPoint({ x: region.x + region.width / 2, y: region.y + region.height / 2 }) ?? point
          openDraft({ anchor, region, comment: '' }, current)
        } else {
          openDraft({ anchor: point, comment: '' }, current)
        }
      }
      return
    }
    if (!fresh()) return
    if (event.altKey && draft.region) {
      let next: ArtifactAnnotationDraft | null = null
      if (event.key === 'ArrowRight') next = resizeAnnotationDraft(draft, step, 0)
      else if (event.key === 'ArrowLeft') next = resizeAnnotationDraft(draft, -step, 0)
      else if (event.key === 'ArrowDown') next = resizeAnnotationDraft(draft, 0, step)
      else if (event.key === 'ArrowUp') next = resizeAnnotationDraft(draft, 0, -step)
      if (next) {
        event.preventDefault()
        keyboardPointRef.current = next.anchor
        setDraft(next)
      }
      return
    }
    let dx = 0
    let dy = 0
    if (event.key === 'ArrowLeft') dx = -step
    else if (event.key === 'ArrowRight') dx = step
    else if (event.key === 'ArrowUp') dy = -step
    else if (event.key === 'ArrowDown') dy = step
    if (dx === 0 && dy === 0) return
    event.preventDefault()
    const next = moveAnnotationDraft(draft, dx, dy)
    keyboardPointRef.current = next.anchor
    setDraft(next)
  }

  const activeRegion = dragBox ?? draft?.region ?? null
  const activeAnchor = draft?.anchor ?? null
  const planeX = plane ? ((plane.targetLeft - plane.hostLeft) / plane.hostWidth) * 100 : 0
  const planeY = plane ? ((plane.targetTop - plane.hostTop) / plane.hostHeight) * 100 : 0
  const planeWidth = plane ? (plane.targetWidth / plane.hostWidth) * 100 : 100
  const planeHeight = plane ? (plane.targetHeight / plane.hostHeight) * 100 : 100
  const hostRegion = (value: ArtifactQuoteRegion): ArtifactQuoteRegion => ({
    x: planeX + (value.x / 100) * planeWidth,
    y: planeY + (value.y / 100) * planeHeight,
    width: (value.width / 100) * planeWidth,
    height: (value.height / 100) * planeHeight
  })
  const hostPoint = (value: ArtifactQuotePoint): ArtifactQuotePoint => ({
    x: planeX + (value.x / 100) * planeWidth,
    y: planeY + (value.y / 100) * planeHeight
  })
  const drawnRegion = activeRegion ? hostRegion(activeRegion) : null
  const drawnAnchor = activeAnchor ? hostPoint(activeAnchor) : null

  return <div
    ref={overlayRef}
    className="ln-artifact-ann-overlay"
    data-testid="artifact-annotation-overlay"
    role="group"
    aria-label={uiAttribute('成果批注区域')}
    tabIndex={0}
    onPointerDown={onPointerDown}
    onPointerMove={onPointerMove}
    onPointerUp={onPointerUp}
    onPointerCancel={onPointerCancel}
    onLostPointerCapture={onLostPointerCapture}
    onKeyDown={onKeyDown}
  >
    <svg
      className="ln-artifact-ann-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"
      width="100%" height="100%" overflow="visible" pointerEvents="none"
    >
      {drawnRegion && <rect
        data-testid="artifact-ann-region"
        x={drawnRegion.x} y={drawnRegion.y} width={drawnRegion.width} height={drawnRegion.height}
        fill="currentColor" fillOpacity={0.14} stroke="currentColor" strokeWidth={1} vectorEffect="non-scaling-stroke"
      />}
      {drawnAnchor && <g data-testid="artifact-ann-pin" transform={`translate(${drawnAnchor.x} ${drawnAnchor.y})`}>
        <circle r={1.6} fill="currentColor" stroke="currentColor" strokeWidth={2} vectorEffect="non-scaling-stroke"/>
      </g>}
    </svg>
    {hint && <small className="ln-artifact-fact-note" role="status" data-testid="artifact-annotation-hint">{hint}</small>}
    {draft && <div
      className="ln-artifact-review-composer ln-artifact-ann-editor"
      data-testid="artifact-annotation-editor"
      data-ann-interactive="true"
      onPointerDown={event => event.stopPropagation()}
    >
      <small className="ln-artifact-doc-meta ln-artifact-fact-value">{draft.region ? uiAttribute('区域批注') : uiAttribute('图钉批注')} · {file}</small>
      <textarea
        ref={commentRef}
        maxLength={1000}
        aria-label={uiAttribute('批注留言')}
        placeholder={uiAttribute('描述要修改的内容…')}
        value={draft.comment}
        rows={2}
        onChange={event => {
          const value = event.target.value
          setDraft(current => current ? { ...current, comment: value } : current)
        }}
      />
      <small className="ln-artifact-fact-note">{uiAttribute('只放入聊天引用草稿，不会自动发送。')}</small>
      <div className="ln-artifact-actions">
        <button type="button" className="ln-artifact-retry" data-testid="artifact-annotation-cancel" onClick={cancel}>{uiAttribute('取消')}</button>
        <button type="button" className="ln-artifact-retry" data-testid="artifact-annotation-confirm" disabled={draft.comment.trim() === ''} onClick={confirm}>{uiAttribute('引用到聊天')}</button>
      </div>
    </div>}
  </div>
}
