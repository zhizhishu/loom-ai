import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AvatarOptions } from 'open-bot-avatar/dom'

const mountAvatar = vi.fn((_host: HTMLElement, _options: AvatarOptions) => ({
  update: vi.fn(),
  destroy: vi.fn()
}))

vi.mock('open-bot-avatar/dom', () => ({ mountAvatar }))

const { createOpenBotAvatarHandle } = await import('./OpenBotAvatar')

const definition = {
  version: 1 as const,
  id: 'star',
  name: 'Star',
  body: { path: 'M50 8 L92 92 H8 Z' },
  eyes: { x: 50, y: 58, spacing: 16, scale: 1 }
}

describe('OpenBotAvatar lifecycle', () => {
  beforeEach(() => {
    mountAvatar.mockClear()
  })

  it('mounts once, pushes updates through update, and destroys exactly once', () => {
    const handle = createOpenBotAvatarHandle()
    const host = {} as HTMLElement

    handle.mount(host, { definition, color: '#1f7cf2', label: '' })
    expect(mountAvatar).toHaveBeenCalledTimes(1)
    const mounted = mountAvatar.mock.results[0].value
    expect(mountAvatar.mock.calls[0][1]).toMatchObject({
      definition,
      color: '#1f7cf2',
      mood: 'idle',
      label: '',
      followPointer: false,
      reducedMotion: true
    })

    handle.update({ definition, color: '#f97316', label: '', motion: 'thinking' })
    expect(mountAvatar).toHaveBeenCalledTimes(1)
    expect(mounted.update).toHaveBeenCalledWith(
      expect.objectContaining({ color: '#f97316', mood: 'thinking' })
    )

    handle.destroy()
    handle.destroy()
    expect(mounted.destroy).toHaveBeenCalledTimes(1)
    expect(mountAvatar).toHaveBeenCalledTimes(1)
  })

  it('stops pointer work for reduced motion and still previews, including live updates', () => {
    const handle = createOpenBotAvatarHandle()
    const live = { definition, color: '#1f7cf2', label: '', followPointer: true, reducedMotion: false }
    handle.mount({} as HTMLElement, { ...live, still: true })
    expect(mountAvatar.mock.calls[0][1]).toMatchObject({ still: true, followPointer: false })
    const { update } = mountAvatar.mock.results[0].value
    handle.update(live)
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ still: false, followPointer: true }))
    handle.update({ ...live, reducedMotion: true })
    expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ reducedMotion: true, followPointer: false }))
    handle.destroy()
  })

  it('re-mounts on a new host and leaves no stale avatar behind', () => {
    const handle = createOpenBotAvatarHandle()
    handle.mount({} as HTMLElement, { definition, color: '#1f7cf2', label: 'Star' })
    handle.mount({} as HTMLElement, { definition, color: '#1f7cf2', label: 'Star' })
    expect(mountAvatar.mock.results[0].value.destroy).toHaveBeenCalledTimes(1)
    expect(mountAvatar).toHaveBeenCalledTimes(2)
  })
})
