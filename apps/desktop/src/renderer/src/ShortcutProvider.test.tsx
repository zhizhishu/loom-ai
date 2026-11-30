import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ShortcutPreferencesApi } from '@contracts'
import { ShortcutProvider, useShortcuts } from './ShortcutProvider'

describe('ShortcutProvider recording', () => {
  it('turns recording on and off through the native shortcut API', async () => {
    const captured: { shortcuts: ReturnType<typeof useShortcuts> } = { shortcuts: null }
    function Capture(): null {
      captured.shortcuts = useShortcuts()
      return null
    }
    const setRecording = vi.fn(async (_recording: boolean) => undefined)
    const api: ShortcutPreferencesApi = {
      get: vi.fn(async () => { throw new Error('get is not part of this test') }),
      save: vi.fn(async () => { throw new Error('save is not part of this test') }),
      onChanged: vi.fn(() => () => undefined),
      setRecording,
      onMouseSide: vi.fn(() => () => undefined)
    }

    renderToStaticMarkup(createElement(ShortcutProvider, { api, platform: 'win32', children: createElement(Capture) }))
    const context = captured.shortcuts
    if (!context) throw new Error('ShortcutProvider did not expose a shortcut context')

    await context.record(vi.fn())
    expect(setRecording).toHaveBeenLastCalledWith(true)
    await context.record(null)
    expect(setRecording).toHaveBeenLastCalledWith(false)
  })
})
