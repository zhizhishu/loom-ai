import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { ShortcutPreferencesApi, ShortcutPreferencesSnapshot } from '@contracts'
import { shortcutDefaults } from '../../shared/shortcuts'
import { ShortcutProvider, saveShortcutPreferences, useShortcuts } from './ShortcutProvider'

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

describe('ShortcutProvider save conflicts', () => {
  it('submits the loaded revision and returns the winning snapshot after a stale save', async () => {
    const current: ShortcutPreferencesSnapshot = { revision: 3, preferences: shortcutDefaults(), degraded: false }
    const next = structuredClone(current.preferences)
    next.sendMode = 'primary-enter'
    const refreshed: ShortcutPreferencesSnapshot = { revision: 4, preferences: structuredClone(current.preferences), degraded: false }
    refreshed.preferences.mouse.side1 = 'back'
    const save = vi.fn(async () => { throw new Error('快捷键设置已在其他窗口更新，请确认后重试保存。') })
    const get = vi.fn(async () => refreshed)
    const api: ShortcutPreferencesApi = {
      get,
      save,
      onChanged: vi.fn(() => () => undefined),
      setRecording: vi.fn(async () => undefined),
      onMouseSide: vi.fn(() => () => undefined)
    }

    const outcome = await saveShortcutPreferences(api, current, next)

    expect(save).toHaveBeenCalledWith({ expectedRevision: 3, preferences: next })
    expect(get).toHaveBeenCalledTimes(1)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind !== 'failed') throw new Error('stale save should not be accepted')
    expect(outcome.refreshed).toEqual(refreshed)
    expect(outcome.error.message).toBe('快捷键设置已在其他窗口更新，请确认后重试保存。')
  })
})
