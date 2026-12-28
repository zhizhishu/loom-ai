import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react'
import { clampPanelWidth, type PanelSide, type PanelWidths } from './panel-resize'

/** Updates the frame CSS variable while dragging (no React rerender of chat
 * transcripts on each pointermove). Commits width only on pointerup. */
export function PanelResizeHandle({ side, frame, widths, sidebarOpen, inspectorOpen, onResize }: {
  side: PanelSide; frame: RefObject<HTMLElement | null>; widths: PanelWidths
  sidebarOpen: boolean; inspectorOpen: boolean; onResize(side: PanelSide, value: number): void
}) {
  const drag = useRef<{ id: number; host: HTMLElement; original: string; pending: number | null; animation: number } | null>(null)
  const variable = side === 'sidebar' ? '--ln-sidebar-width' : '--ln-inspector-width'
  const update = (wanted: number) => {
    const host = frame.current
    if (!host) return
    const live: PanelWidths = {
      sidebar: Number.parseFloat(host.style.getPropertyValue('--ln-sidebar-width')) || widths.sidebar,
      inspector: Number.parseFloat(host.style.getPropertyValue('--ln-inspector-width')) || widths.inspector
    }
    const value = clampPanelWidth(side, wanted, host.clientWidth, live, sidebarOpen, inspectorOpen)
    if (!Number.isFinite(value)) return
    host.style.setProperty(variable, `${value}px`)
    return value
  }
  const finish = useCallback((commit = false) => {
    const current = drag.current
    if (!current) return
    drag.current = null
    if (current.animation) cancelAnimationFrame(current.animation)
    current.host.classList.remove('ln-is-resizing')
    if (!commit) current.host.style.setProperty(variable, current.original)
  }, [variable])
  useLayoutEffect(() => () => finish(), [finish])
  const start = (event: React.PointerEvent<HTMLDivElement>) => {
    const host = frame.current
    if (event.button !== 0 || !host || host.classList.contains('ln-is-resizing')) return
    event.preventDefault()
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { return }
    drag.current = { id: event.pointerId, host, original: host.style.getPropertyValue(variable), pending: null, animation: 0 }
    host.classList.add('ln-is-resizing')
  }
  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (!current || current.id !== event.pointerId) return
    const rect = current.host.getBoundingClientRect()
    current.pending = side === 'sidebar' ? event.clientX - rect.left : rect.right - event.clientX
    if (!current.animation) current.animation = requestAnimationFrame(() => {
      current.animation = 0
      if (current.pending !== null) update(current.pending)
    })
  }
  const stop = (event: React.PointerEvent<HTMLDivElement>) => {
    const current = drag.current
    if (!current || current.id !== event.pointerId) return
    const value = event.type === 'pointerup' && current.pending !== null ? update(current.pending) : undefined
    finish(value !== undefined)
    if (value !== undefined) onResize(side, value)
  }
  const keyboard = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    if (frame.current?.classList.contains('ln-is-resizing')) return
    const value = widths[side] + (side === 'sidebar' ? 1 : -1) * (event.key === 'ArrowRight' ? 24 : -24)
    const next = update(value)
    if (next !== undefined) onResize(side, next)
  }
  return <div className="ln-panel-resize" role="separator" tabIndex={0}
    aria-label={side === 'sidebar' ? '调整左侧会话栏宽度' : '调整右侧工作栏宽度'}
    aria-orientation="vertical" aria-valuemin={side === 'sidebar' ? 190 : 245}
    aria-valuemax={side === 'sidebar' ? 510 : 720} aria-valuenow={Math.round(widths[side])}
    title="拖动改变宽度 · 键盘左右箭头也可调整"
    onPointerDown={start} onPointerMove={move} onPointerUp={stop}
    onPointerCancel={stop} onLostPointerCapture={stop}
    onKeyDown={keyboard}><span aria-hidden="true"/></div>
}
