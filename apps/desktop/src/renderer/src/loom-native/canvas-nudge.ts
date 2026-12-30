import { CANVAS_DOT_GAP } from './infinite-canvas-model'

/** Plain arrow keys move by a third of the lattice; Shift moves one full dot pitch. */
export const CANVAS_NUDGE_STEP = CANVAS_DOT_GAP / 3
export const CANVAS_NUDGE_LARGE_STEP = CANVAS_DOT_GAP

export interface CanvasNudgeKey {
  key: string
  shiftKey?: boolean
  altKey?: boolean
  ctrlKey?: boolean
  metaKey?: boolean
  isComposing?: boolean
  keyCode?: number
}

export interface CanvasNudgeDelta {
  x: number
  y: number
}

/**
 * Resolve an arrow key to a world-space card nudge. Returns null for key
 * combinations that belong to input methods, browser/OS shortcuts, or other
 * controls so the caller leaves the event untouched.
 */
export function canvasNudgeDelta(event: CanvasNudgeKey): CanvasNudgeDelta | null {
  if (event.isComposing || event.keyCode === 229) return null
  if (event.altKey || event.ctrlKey || event.metaKey) return null
  const step = event.shiftKey ? CANVAS_NUDGE_LARGE_STEP : CANVAS_NUDGE_STEP
  switch (event.key) {
    case 'ArrowLeft': return { x: -step, y: 0 }
    case 'ArrowRight': return { x: step, y: 0 }
    case 'ArrowUp': return { x: 0, y: -step }
    case 'ArrowDown': return { x: 0, y: step }
    default: return null
  }
}
