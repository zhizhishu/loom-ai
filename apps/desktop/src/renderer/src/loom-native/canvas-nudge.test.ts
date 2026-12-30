import { describe, expect, it } from 'vitest'
import { CANVAS_DOT_GAP, CANVAS_MAX_COORD, createGroupCard, createNoteCard, repositionCanvasCard } from './infinite-canvas-model'
import { CANVAS_NUDGE_LARGE_STEP, CANVAS_NUDGE_STEP, canvasNudgeDelta } from './canvas-nudge'

describe('canvas keyboard nudge delta', () => {
  it('maps arrow keys to small world deltas and Shift to a full lattice step', () => {
    expect(CANVAS_NUDGE_STEP).toBeGreaterThan(0)
    expect(CANVAS_NUDGE_LARGE_STEP).toBe(CANVAS_DOT_GAP)
    expect(canvasNudgeDelta({ key: 'ArrowLeft' })).toEqual({ x: -CANVAS_NUDGE_STEP, y: 0 })
    expect(canvasNudgeDelta({ key: 'ArrowRight' })).toEqual({ x: CANVAS_NUDGE_STEP, y: 0 })
    expect(canvasNudgeDelta({ key: 'ArrowUp' })).toEqual({ x: 0, y: -CANVAS_NUDGE_STEP })
    expect(canvasNudgeDelta({ key: 'ArrowDown' })).toEqual({ x: 0, y: CANVAS_NUDGE_STEP })
    expect(canvasNudgeDelta({ key: 'ArrowRight', shiftKey: true })).toEqual({ x: CANVAS_NUDGE_LARGE_STEP, y: 0 })
    expect(canvasNudgeDelta({ key: 'ArrowUp', shiftKey: true })).toEqual({ x: 0, y: -CANVAS_NUDGE_LARGE_STEP })
  })

  it('moves original group contents exactly once, rejects invalid moves as a unit and leaves siblings alone', () => {
    const group = createGroupCard({ x: 0, y: 0, width: 600, height: 400 })
    const note = createNoteCard({ x: 20, y: 30, width: 200, height: 120 })
    const outside = createNoteCard({ x: 700, y: 0, width: 200, height: 120 })
    const cards = [group, note, outside]
    const moved = repositionCanvasCard(cards, group.id, { ...group, x: 24, width: 800 })!
    expect(moved[0]).toMatchObject({ x: 24, width: 800 })
    expect(moved[1]).toMatchObject({ x: 44, y: 30 })
    expect(moved[2]).toBe(outside)
    expect(repositionCanvasCard(cards, group.id, { ...group, x: CANVAS_MAX_COORD })).toBeNull()
    expect(repositionCanvasCard(cards, note.id, { ...note, width: NaN })).toBeNull()
    expect(group.x).toBe(0)
    expect(note.x).toBe(20)
  })

  it('leaves modifiers, composition and non-arrow keys to existing handlers', () => {
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
      expect(canvasNudgeDelta({ key, altKey: true })).toBeNull()
      expect(canvasNudgeDelta({ key, ctrlKey: true })).toBeNull()
      expect(canvasNudgeDelta({ key, metaKey: true })).toBeNull()
      expect(canvasNudgeDelta({ key, isComposing: true })).toBeNull()
      expect(canvasNudgeDelta({ key, keyCode: 229 })).toBeNull()
      expect(canvasNudgeDelta({ key, shiftKey: true, ctrlKey: true })).toBeNull()
    }
    expect(canvasNudgeDelta({ key: 'Enter' })).toBeNull()
    expect(canvasNudgeDelta({ key: ' ' })).toBeNull()
    expect(canvasNudgeDelta({ key: 'Delete' })).toBeNull()
  })
})
