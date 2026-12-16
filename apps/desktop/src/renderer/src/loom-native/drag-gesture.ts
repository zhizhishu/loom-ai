// Adapted from chisacode-remote's sidebar-gesture-arbitration and sidebar-reorder (MIT).
export type LongPressMoveDecision = 'none' | 'cancel_long_press' | 'vertical_scroll' | 'horizontal_swipe' | 'start_drag'

export function decideLongPressMove(input: {
  dragArmed: boolean
  didStartDrag: boolean
  startPoint: { x: number; y: number } | null
  currentPoint: { x: number; y: number }
  cancelSlopPx?: number
  scrollSlopPx?: number
  swipeSlopPx?: number
  directionalDominanceRatio?: number
  dragSlopPx?: number
}): LongPressMoveDecision {
  if (!input.startPoint || input.didStartDrag) return 'none'
  const dx = Math.abs(input.currentPoint.x - input.startPoint.x)
  const dy = Math.abs(input.currentPoint.y - input.startPoint.y)
  const distance = Math.hypot(dx, dy)
  if (input.dragArmed) return distance > (input.dragSlopPx ?? 8) ? 'start_drag' : 'none'

  const ratio = input.directionalDominanceRatio ?? 1.5
  if (dy >= dx * ratio && dy > (input.scrollSlopPx ?? 6)) return 'vertical_scroll'
  if (dx >= dy * ratio && dx > (input.swipeSlopPx ?? 8)) return 'horizontal_swipe'
  return distance > (input.cancelSlopPx ?? 10) ? 'cancel_long_press' : 'none'
}

export function shouldOpenContextMenuOnPressOut(input: { longPressArmed: boolean; didStartDrag: boolean }): boolean {
  return input.longPressArmed && !input.didStartDrag
}

export function mergeWithRemainder(currentOrder: readonly string[], reorderedVisibleKeys: readonly string[]): string[] {
  const visible = new Set(reorderedVisibleKeys)
  return [...reorderedVisibleKeys, ...currentOrder.filter(id => !visible.has(id))]
}

export function hasVisibleOrderChanged(input: { currentOrder: readonly string[]; reorderedVisibleKeys: readonly string[] }): boolean {
  const visible = new Set(input.reorderedVisibleKeys)
  const prior = input.currentOrder.filter(id => visible.has(id))
  return prior.length !== input.reorderedVisibleKeys.length ||
    input.reorderedVisibleKeys.some((id, index) => prior[index] !== id)
}

export function moveItemByIndex<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  const next = [...items]
  const validIndex = (index: number) => Number.isInteger(index) && index >= 0 && index < items.length
  if (fromIndex === toIndex || !validIndex(fromIndex) || !validIndex(toIndex)) return next
  const [item] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, item)
  return next
}
