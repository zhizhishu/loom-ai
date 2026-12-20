// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConversationItem } from './types'
import { applyCustomConversationOrder, readConversationOrder, writeConversationOrder } from './conversation-order'
import { decideLongPressMove, hasVisibleOrderChanged, mergeWithRemainder, moveItemByIndex, shouldOpenContextMenuOnPressOut } from './drag-gesture'
import { useSortableList } from './useSortableList'

describe('drag decisions', () => {
  const move = (x: number, y: number, dragArmed = false) => decideLongPressMove({
    startPoint: { x: 0, y: 0 }, currentPoint: { x, y }, dragArmed, didStartDrag: false
  })

  it('reserves scrolling and swiping until the hold, then uses the drag threshold', () => {
    expect(move(0, 6)).toBe('none')
    expect(move(1, -7)).toBe('vertical_scroll')
    expect(move(-9, 3)).toBe('horizontal_swipe')
    expect(move(8, 8)).toBe('cancel_long_press')
    expect(move(0, 8, true)).toBe('none')
    expect(move(9, 0, true)).toBe('start_drag')
    expect(shouldOpenContextMenuOnPressOut({ longPressArmed: true, didStartDrag: false })).toBe(true)
    expect(shouldOpenContextMenuOnPressOut({ longPressArmed: true, didStartDrag: true })).toBe(false)
  })

  it('preserves the hidden remainder and detects only visible changes', () => {
    const currentOrder = ['a', 'hidden', 'b', 'c'] as const
    const visible = ['a', 'b', 'c'] as const
    const moved = moveItemByIndex(visible, 0, 2)
    expect(mergeWithRemainder(currentOrder, moved)).toEqual(['b', 'c', 'a', 'hidden'])
    expect(hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys: visible })).toBe(false)
    expect(hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys: moved })).toBe(true)
    expect(moveItemByIndex(visible, -1, 1)).toEqual(['a', 'b', 'c'])
  })

  it('a6_f28_2 preserves the hidden remainder and detects only visible changes', () => {
    const currentOrder = ['a', 'quiet-item', 'b', 'c'] as const
    const visible = ['a', 'b', 'c'] as const
    const moved = moveItemByIndex(visible, 0, 2)
    expect(mergeWithRemainder(currentOrder, moved)).toEqual(['b', 'c', 'a', 'quiet-item'])
    expect(hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys: visible })).toBe(false)
    expect(hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys: moved })).toBe(true)
    expect(moveItemByIndex(visible, -1, 1)).toEqual(['a', 'b', 'c'])
  })

  it('a6_f28_0 preserves the hidden remainder and detects only visible changes', () => {
    const currentOrder = ['a', 'z', 'b', 'c'] as const
    const visible = ['a', 'b', 'c'] as const
    const moved = moveItemByIndex(visible, 0, 2)
    expect(mergeWithRemainder(currentOrder, moved)).toEqual(['b', 'c', 'a', 'z'])
    expect(hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys: visible })).toBe(false)
    expect(hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys: moved })).toBe(true)
    expect(moveItemByIndex(visible, -1, 1)).toEqual(['a', 'b', 'c'])
  })

  it('a6_f28_1 preserves the hidden remainder and detects only visible changes', () => {
    const currentOrder = ['a', '0', 'b', 'c'] as const
    const visible = ['a', 'b', 'c'] as const
    const moved = moveItemByIndex(visible, 0, 2)
    expect(mergeWithRemainder(currentOrder, moved)).toEqual(['b', 'c', 'a', '0'])
    expect(hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys: visible })).toBe(false)
    expect(hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys: moved })).toBe(true)
    expect(moveItemByIndex(visible, -1, 1)).toEqual(['a', 'b', 'c'])
  })

  it('a6_f28_3 preserves the hidden remainder and detects only visible changes', () => {
    const currentOrder = ['a', '隐藏', 'b', 'c'] as const
    const visible = ['a', 'b', 'c'] as const
    const moved = moveItemByIndex(visible, 0, 2)
    expect(mergeWithRemainder(currentOrder, moved)).toEqual(['b', 'c', 'a', '隐藏'])
    expect(hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys: visible })).toBe(false)
    expect(hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys: moved })).toBe(true)
    expect(moveItemByIndex(visible, -1, 1)).toEqual(['a', 'b', 'c'])
  })
})

describe('conversation order', () => {
  const key = 'loom.sidebar.conversationOrder.v1'
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.removeItem(key)
  })

  it('keeps new rows at the front in normal order without reviving deleted ids', () => {
    const rows: ConversationItem[] = ['a', 'b', 'd', 'c'].map(id => ({
      id, title: id, threadId: id, agentId: null, missionId: null, subtitle: '', updatedAt: null, unread: false
    }))
    writeConversationOrder(['b', 'gone', 'a'])
    expect(localStorage.getItem(key)).toBe('["b","gone","a"]')
    expect(applyCustomConversationOrder(rows, readConversationOrder()).map(row => row.id)).toEqual(['c', 'd', 'b', 'a'])
    expect(rows.map(row => row.id)).toEqual(['a', 'b', 'd', 'c'])
  })

  it('handles corrupt data and unavailable storage', () => {
    localStorage.setItem(key, '{')
    expect(readConversationOrder()).toEqual([])
    localStorage.setItem(key, '["a",42,"a",null,"b"]')
    expect(readConversationOrder()).toEqual(['a', 'b'])
    vi.stubGlobal('localStorage', undefined)
    expect(readConversationOrder()).toEqual([])
    expect(() => writeConversationOrder(['a'])).not.toThrow()
  })
})

describe('sortable bindings', () => {
  const reorder = vi.fn(), menu = vi.fn(), select = vi.fn()
  let host: HTMLDivElement, root: Root
  let a: HTMLButtonElement, b: HTMLButtonElement

  function List() {
    const { bindItem } = useSortableList({ ids: ['a', 'b'], onReorder: reorder, onLongPressMenu: menu })
    return createElement('div', null, ...['a', 'b'].map(id => {
      const attrs = { key: id, 'data-sortable-id': id, onClick: select, ...bindItem(id) }
      return createElement('button', attrs, id)
    }))
  }

  function pointer(type: string, clientY = 0, pointerType = 'touch', clientX = 0) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY, clientX })
    Object.assign(event, { pointerId: 1, pointerType })
    act(() => { a.dispatchEvent(event) })
    return event
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => root.render(createElement(List)))
    ;[a, b] = host.querySelectorAll('button')
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => b })
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    Reflect.deleteProperty(document, 'elementFromPoint')
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('does not eat a short click; a drag consumes only its own click', () => {
    pointer('pointerdown', 0, 'mouse')
    pointer('pointermove', 6, 'mouse')
    pointer('pointerup', 6, 'mouse')
    a.click()
    expect(select).toHaveBeenCalledTimes(1)
    pointer('pointerdown', 0, 'mouse')
    pointer('pointermove', 9, 'mouse')
    expect(b.dataset.dragOver).toBe('after')
    pointer('pointerup', 9, 'mouse')
    expect(reorder).toHaveBeenCalledWith(['b', 'a'])
    a.click()
    expect(select).toHaveBeenCalledTimes(1)
    a.click()
    expect(select).toHaveBeenCalledTimes(2)
  })

  it('allows early scrolling; only an armed release opens the menu', () => {
    pointer('pointerdown')
    expect(pointer('pointermove', 7).defaultPrevented).toBe(false)
    act(() => { vi.advanceTimersByTime(300) })
    pointer('pointerup', 7)
    expect(menu).not.toHaveBeenCalled()
    pointer('pointerdown')
    act(() => { vi.advanceTimersByTime(280) })
    expect(a.dataset.longPressArmed).toBe('true')
    expect(menu).not.toHaveBeenCalled()
    pointer('pointerup', 1)
    expect(menu).toHaveBeenCalledWith('a', { x: 0, y: 1 })
  })

  it('uses the horizontal midpoint for a mobile roster, including pen input', () => {
    a.parentElement!.style.cssText = 'display:flex;flex-direction:row'
    pointer('pointerdown', 0, 'pen')
    act(() => { vi.advanceTimersByTime(280) })
    pointer('pointermove', -1, 'pen', 12)
    expect(b.dataset.dragOver).toBe('after')
    pointer('pointerup', -1, 'pen', 12)
    expect(reorder).toHaveBeenCalledWith(['b', 'a'])
    expect(menu).not.toHaveBeenCalled()
  })

  it('locks scroll after arming and never opens a menu when a drag is canceled', () => {
    pointer('pointerdown')
    act(() => { vi.advanceTimersByTime(280) })
    expect(a.dispatchEvent(new Event('touchmove', { cancelable: true }))).toBe(false)
    expect(pointer('pointermove', 9).defaultPrevented).toBe(true)
    pointer('pointercancel')
    pointer('pointerup')
    expect(a.dataset.dragging).toBeUndefined()
    expect(menu).not.toHaveBeenCalled()
    expect(reorder).not.toHaveBeenCalled()
  })
})
