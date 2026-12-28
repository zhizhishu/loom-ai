// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { PanelResizeHandle } from './PanelResizeHandle'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it.each(['pointercancel', 'lostpointercapture', 'unmount'])('rolls back the live width on %s without saving it', end => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
  const frame = document.createElement('section')
  Object.defineProperty(frame, 'clientWidth', { value: 1280 })
  frame.style.setProperty('--ln-sidebar-width', '254px')
  const root = createRoot(frame), save = vi.fn()
  act(() => root.render(<PanelResizeHandle side="sidebar" frame={{ current: frame }} widths={{ sidebar: 264, inspector: 470 }}
    sidebarOpen inspectorOpen onResize={save}/>))
  const handle = frame.querySelector<HTMLElement>('[role=separator]')!
  const send = (type: string, pointerId: number, clientX = 254) => handle.dispatchEvent(
    new PointerEvent(type, { pointerId, clientX, button: 0, bubbles: true, cancelable: true }))
  const width = () => frame.style.getPropertyValue('--ln-sidebar-width')
  handle.setPointerCapture = vi.fn().mockImplementationOnce(() => { throw new DOMException('Lost touch', 'NotFoundError') })
  send('pointerdown', 9)
  expect(frame.classList.contains('ln-is-resizing')).toBe(false)
  send('pointerdown', 1)
  send('pointermove', 1, 310)
  send('pointermove', 2, 200)
  send('pointerup', 2, 200)
  vi.advanceTimersToNextFrame()
  expect(width()).toBe('310px')
  handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  expect(save).not.toHaveBeenCalled()
  send('pointermove', 1, 290)
  if (end === 'unmount') act(() => root.unmount())
  else send(end, 1)
  vi.advanceTimersToNextFrame()
  expect(width()).toBe('254px')
  expect(frame.classList.contains('ln-is-resizing')).toBe(false)
  expect(save).not.toHaveBeenCalled()
  if (end === 'unmount') return
  send('pointerdown', 3)
  send('pointermove', 3, 285)
  send('pointerup', 3, 285)
  send('lostpointercapture', 3)
  expect(width()).toBe('285px')
  expect(save).toHaveBeenCalledExactlyOnceWith('sidebar', 285)
  handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  expect(save).toHaveBeenLastCalledWith('sidebar', 288)
  act(() => root.unmount())
})
