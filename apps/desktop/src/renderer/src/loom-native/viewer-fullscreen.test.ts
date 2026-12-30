// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { useViewerFullscreen } from './viewer-fullscreen'

afterEach(() => { vi.unstubAllGlobals() })

async function withReader(run: (reader: HTMLDivElement, view: () => ReturnType<typeof useViewerFullscreen>) => Promise<void>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  let current!: ReturnType<typeof useViewerFullscreen>
  function Reader() {
    current = useViewerFullscreen()
    return createElement('div', { tabIndex: -1, ref: current.host })
  }
  try {
    await act(async () => { root.render(createElement(Reader)) })
    await run(current.host.current!, () => current)
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
  }
}

it('coalesces rapid opens and ignores IME, repeat and already-consumed Escape', async () => {
  await withReader(async (reader, view) => {
    const request = vi.fn().mockRejectedValue(new Error('denied'))
    const show = vi.fn(), hide = vi.fn()
    Object.defineProperties(reader, {
      requestFullscreen: { value: request }, showPopover: { value: show }, hidePopover: { value: hide }
    })
    await act(async () => { view().open(); view().open() })
    expect(request).toHaveBeenCalledTimes(1)
    expect(show).toHaveBeenCalledTimes(1)
    for (const property of ['isComposing', 'repeat', 'defaultPrevented']) {
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      if (property === 'defaultPrevented') event.preventDefault()
      else Object.defineProperty(event, property, { value: true })
      await act(async () => { reader.dispatchEvent(event) })
      expect(view().full).toBe(true)
    }
    await act(async () => { reader.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(view().full).toBe(false)
    expect(hide).toHaveBeenCalledTimes(1)
  })
})

it('unwinds late native entry only for its own host, not an intervening fullscreen owner', async () => {
  const previous = Object.getOwnPropertyDescriptor(document, 'fullscreenElement')
  const exit = Object.getOwnPropertyDescriptor(document, 'exitFullscreen')
  let owner: Element | null = null
  const leave = vi.fn(async () => { owner = null })
  Object.defineProperties(document, {
    fullscreenElement: { configurable: true, get: () => owner },
    exitFullscreen: { configurable: true, value: leave }
  })
  try {
    await withReader(async (reader, view) => {
      let resolve!: () => void
      const request = vi.fn(() => new Promise<void>(done => { resolve = done }))
      Object.defineProperty(reader, 'requestFullscreen', { value: request })
      await act(async () => { view().open(); view().close() })
      owner = reader
      await act(async () => { resolve() })
      expect(leave).toHaveBeenCalledTimes(1)
      await act(async () => { view().open(); view().close() })
      owner = document.body
      await act(async () => { resolve(); view().open() })
      expect(request).toHaveBeenCalledTimes(2)
      expect(leave).toHaveBeenCalledTimes(1)
      expect(view().full).toBe(false)
    })
  } finally {
    if (previous) Object.defineProperty(document, 'fullscreenElement', previous)
    else Reflect.deleteProperty(document, 'fullscreenElement')
    if (exit) Object.defineProperty(document, 'exitFullscreen', exit)
    else Reflect.deleteProperty(document, 'exitFullscreen')
  }
})
