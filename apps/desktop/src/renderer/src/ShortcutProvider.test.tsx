import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ShortcutPreferencesApi } from '@contracts'
import { ShortcutProvider, useShortcuts } from './ShortcutProvider'

describe('ShortcutProvider recording', () => {
  it('turns recording on and off through the native shortcut API', async () => {
    let shortcuts: ReturnType<typeof useShortcuts> = null
    function Capture(): null {
      shortcuts = useShortcuts()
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

    renderToStaticMarkup(createElement(ShortcutProvider, { api, platform: 'win32' }, createElement(Capture)))
    if (!shortcuts) throw new Error('ShortcutProvider did not expose a shortcut context')
    const context = shortcuts

    await context.record(vi.fn())
    expect(setRecording).toHaveBeenLastCalledWith(true)
    await context.record(null)
    expect(setRecording).toHaveBeenLastCalledWith(false)
  })
})
