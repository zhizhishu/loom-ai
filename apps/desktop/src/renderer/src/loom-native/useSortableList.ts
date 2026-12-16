import { useCallback, useEffect, useRef, useState } from 'react'
import { decideLongPressMove, hasVisibleOrderChanged, moveItemByIndex, shouldOpenContextMenuOnPressOut } from './drag-gesture'

export interface SortableItemBindings {
  onPointerDown(event: React.PointerEvent): void
  onPointerMove(event: React.PointerEvent): void
  onPointerUp(event: React.PointerEvent): void
  onPointerCancel(event: React.PointerEvent): void
  onContextMenu?(event: React.MouseEvent): void
  'data-dragging'?: 'true'
  'data-drag-over'?: 'before' | 'after'
  'data-long-press-armed'?: 'true'
}

type Position = { overId: string | null; overEdge: 'before' | 'after' | null }
type Press = Position & {
  id: string
  pointer: number
  row: Element
  start: { x: number; y: number }
  touch: boolean
  horizontal: boolean
  longPressArmed: boolean
  didStartDrag: boolean
  release(): void
}

function point(event: React.MouseEvent) {
  return { x: event.clientX, y: event.clientY }
}

// Consume only the compatibility click for this release, never the next press.
function suppressClick(row: Element) {
  const controller = new AbortController()
  const options = { capture: true, once: true, signal: controller.signal }
  const clear = () => controller.abort()
  window.addEventListener('pointerdown', clear, options)
  window.addEventListener('keydown', clear, options)
  window.addEventListener('click', event => {
    if (event.target instanceof Node && row.contains(event.target)) {
      event.preventDefault()
      event.stopPropagation()
    }
    clear()
  }, options)
  window.setTimeout(clear, 450)
}

export function useSortableList(options: {
  ids: readonly string[]
  disabled?: boolean
  longPressMs?: number
  onReorder(nextIds: string[]): void
  onLongPressMenu?(id: string, point: { x: number; y: number }): void
}): {
  draggingId: string | null
  overId: string | null
  overEdge: 'before' | 'after' | null
  bindItem(id: string): SortableItemBindings
  isDragging: boolean
} {
  const { ids, disabled, longPressMs = 280, onReorder, onLongPressMenu } = options
  const active = useRef<Press | null>(null)
  const [view, setView] = useState<Press | null>(null)
  const cancel = useCallback(() => {
    const press = active.current
    active.current = null
    press?.release()
    setView(null)
  }, [])
  useEffect(() => {
    if (disabled) cancel()
    return () => {
      const press = active.current
      active.current = null
      press?.release()
    }
  }, [disabled, cancel])

  function down(id: string, event: React.PointerEvent) {
    if (disabled || event.button !== 0 || event.defaultPrevented) return
    if (active.current) return cancel()
    const row = event.currentTarget
    const pointer = event.pointerId
    const touch = event.pointerType === 'touch' || event.pointerType === 'pen'
    const canDrag = ids.includes(id) && ids.length > 1
    if (!canDrag && (!touch || !onLongPressMenu)) return

    const parent = row.parentElement && getComputedStyle(row.parentElement)
    const horizontal = parent?.display === 'flex' && parent.flexDirection === 'row'
    // Capture the actual target, not its row: an ordinary click still reaches the nested button.
    const target = event.target instanceof Element ? event.target : row
    if (event.isTrusted) target.setPointerCapture?.(pointer)
    let timer: number | undefined
    const guardScroll = (move: Event) => {
      if (press.longPressArmed && canDrag && move.cancelable) move.preventDefault()
    }
    const press: Press = {
      id, row, pointer, touch, horizontal, start: point(event),
      longPressArmed: false, didStartDrag: false, overId: null, overEdge: null,
      release() {
        window.clearTimeout(timer)
        window.removeEventListener('blur', cancel)
        target.removeEventListener('lostpointercapture', cancel)
        row.removeEventListener('touchmove', guardScroll)
        if (target.hasPointerCapture?.(pointer)) target.releasePointerCapture(pointer)
      }
    }
    active.current = press
    window.addEventListener('blur', cancel)
    target.addEventListener('lostpointercapture', cancel)
    if (touch) {
      // Pointer events alone cannot cancel native scrolling once the browser has claimed it.
      row.addEventListener('touchmove', guardScroll, { passive: false })
      timer = window.setTimeout(() => {
        if (!row.isConnected) return cancel()
        press.longPressArmed = true
        setView({ ...press })
      }, longPressMs)
    }
  }

  function move(event: React.PointerEvent) {
    const press = active.current
    if (!press || event.pointerId !== press.pointer || disabled) return
    if (!press.didStartDrag) {
      if (press.touch) {
        const decision = decideLongPressMove({
          dragArmed: press.longPressArmed, didStartDrag: false,
          startPoint: press.start, currentPoint: point(event)
        })
        if (decision === 'none') return
        if (decision !== 'start_drag') return cancel()
      } else {
        const delta = press.horizontal ? event.clientX - press.start.x : event.clientY - press.start.y
        if (Math.abs(delta) <= 6) return
      }
      if (ids.length < 2 || !ids.includes(press.id)) return cancel()
      press.didStartDrag = true
    }
    event.preventDefault()
    // Capture keeps event.target on the source. Hit-test the real row under the pointer.
    const hit = document.elementFromPoint?.(event.clientX, event.clientY) ?? event.target
    const row = hit instanceof Element ? hit.closest<HTMLElement>('[data-sortable-id]') : null
    const id = row?.dataset.sortableId
    press.overId = null
    press.overEdge = null
    if (row && id && id !== press.id && ids.includes(id) && row.parentElement === press.row.parentElement) {
      const box = row.getBoundingClientRect()
      const before = press.horizontal ? event.clientX < box.left + box.width / 2 : event.clientY < box.top + box.height / 2
      press.overId = id
      press.overEdge = before ? 'before' : 'after'
    }
    if (!view?.didStartDrag || view.overId !== press.overId || view.overEdge !== press.overEdge) setView({ ...press })
  }

  function up(event: React.PointerEvent) {
    const press = active.current
    if (!press || event.pointerId !== press.pointer) return
    cancel()
    if (disabled) return
    if (onLongPressMenu && shouldOpenContextMenuOnPressOut(press)) {
      suppressClick(press.row)
      onLongPressMenu(press.id, point(event))
    }
    if (!press.didStartDrag) return
    suppressClick(press.row)
    if (!press.overId) return
    const from = ids.indexOf(press.id)
    const over = ids.indexOf(press.overId)
    if (from < 0 || over < 0) return
    const slot = over + Number(press.overEdge === 'after')
    const next = moveItemByIndex(ids, from, slot > from ? slot - 1 : slot)
    if (hasVisibleOrderChanged({ currentOrder: ids, reorderedVisibleKeys: next })) onReorder(next)
  }

  const draggingId = view?.didStartDrag ? view.id : null
  function bindItem(id: string): SortableItemBindings {
    return {
      onPointerDown: event => down(id, event),
      onPointerMove: move,
      onPointerUp: up,
      onPointerCancel: event => { if (active.current?.pointer === event.pointerId) cancel() },
      onContextMenu: event => {
        if (!onLongPressMenu || disabled) return
        event.preventDefault()
        if (!active.current?.touch && (event.nativeEvent as PointerEvent).pointerType !== 'touch') {
          onLongPressMenu(id, point(event))
        }
      },
      'data-dragging': draggingId === id ? 'true' : undefined,
      'data-drag-over': view?.overId === id ? view.overEdge ?? undefined : undefined,
      'data-long-press-armed': view?.id === id && view.longPressArmed && !view.didStartDrag ? 'true' : undefined
    }
  }
  return { draggingId, overId: view?.overId ?? null, overEdge: view?.overEdge ?? null, bindItem, isDragging: draggingId !== null }
}
