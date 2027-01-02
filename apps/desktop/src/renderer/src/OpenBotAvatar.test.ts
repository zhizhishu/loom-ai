// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultBotAvatar } from './default-bot-avatar'
import type { BotLivingState, LivingAvatarProps } from './OpenBotAvatar'
import { APPEARANCE_READING_CHANGED } from './reduced-motion'

import type { AvatarOptions } from 'open-bot-avatar/dom'

const mountAvatar = vi.fn((_host: HTMLElement, _options: AvatarOptions) => ({
  update: vi.fn(),
  destroy: vi.fn()
}))

vi.mock('open-bot-avatar/dom', () => ({ mountAvatar }))

const { createOpenBotAvatarHandle, OpenBotAvatar, createBlinkSchedule } = await import('./OpenBotAvatar')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const definition = {
  version: 1 as const,
  id: 'star',
  name: 'Star',
  body: { path: 'M50 8 L92 92 H8 Z' },
  eyes: { x: 50, y: 58, spacing: 16, scale: 1 }
}

describe('living organic avatars', () => {
  const primary = defaultBotAvatar('pi', true)!
  const face = (props: LivingAvatarProps = {}) => createElement(OpenBotAvatar, {
    agentId: 'pi', label: 'Pi', definition: primary.shape.definition, color: primary.color, organic: primary.organic, ...props
  })

  it('keeps the primary silhouette and its satellite without a forehead stripe or SMIL', () => {
    const html = renderToStaticMarkup(face({ idleAnimated: true }))
    expect(primary.organic).toMatchObject({ shape: 'loom', color: '#5B5CE6' })
    expect(html).toContain('class="rok-orb-satellite"')
    expect(html).not.toContain('M21 27Q39')
    expect(html).not.toContain('animateTransform')
    expect(html).not.toContain('data-living-motion')
    expect(html.match(/height="26.4"/g)).toHaveLength(2)
  })

  it('selects all twelve calibrated faces with explicit state taking precedence', () => {
    const markers: Record<BotLivingState, string> = {
      idle: 'ln-living-blink', listening: 'data-eye="left"', thinking: 'ln-living-dot-3', working: 'ln-avatar-wiggle',
      streaming: 'ln-living-sway', searching: 'ln-living-radar', waiting: 'ln-living-orbit', spawning: 'ln-living-gather',
      blocked: 'ln-living-blink', drowsy: 'height="4"', finished: 'Q0 -5.5', failed: 'M-4 -4L4 4'
    }
    for (const livingState of Object.keys(markers) as BotLivingState[]) {
      const html = renderToStaticMarkup(face({ livingState, thinking: true }))
      expect(html).toContain(`data-living-state="${livingState}"`)
      expect(html).toContain(markers[livingState])
    }
    expect(renderToStaticMarkup(face({ thinking: true }))).toContain('living-face-thinking')
    expect(renderToStaticMarkup(face({ showRunningDot: true }))).toContain('avatar-running-dot')
    expect(renderToStaticMarkup(face({ showPendingDot: true }))).toContain('avatar-pending-dot')
  })

  it('seeds irregular blinks per agent and never chains short intervals', () => {
    const sample = (id: string) => Array.from({ length: 200 }, createBlinkSchedule(id))
    const delays = sample('pi')
    expect(delays).toEqual(sample('pi'))
    expect(delays).not.toEqual(sample('nova'))
    expect(delays.some(delay => delay <= 520)).toBe(true)
    expect(delays.every((delay, index) => (delay >= 2200 && delay <= 5600)
      || (delay >= 340 && delay <= 520 && delays[index - 1] >= 2200))).toBe(true)
  })

  it('animates only opted-in idle portraits and keeps a welcome poke target through listening', () => {
    const host = document.createElement('div')
    const root = createRoot(host)
    const previous = document.documentElement.dataset.motionPreference
    try {
      document.documentElement.dataset.motionPreference = 'system'
      act(() => root.render(face({ livingState: 'idle' })))
      expect(host.querySelector('[data-living-motion], button')).toBeNull()
      act(() => root.render(face({ livingState: 'idle', idleAnimated: true, pokeable: true })))
      const poke = host.querySelector<HTMLButtonElement>('button.ln-living-poke')!
      expect(host.querySelector('[data-living-motion] [data-testid="living-face-idle"]')).not.toBeNull()
      act(() => poke.click())
      expect(poke.dataset.pokeEffect).toBe('spin')
      act(() => root.render(face({ livingState: 'listening', idleAnimated: true, pokeable: true })))
      expect(poke.querySelector('[data-testid="living-face-listening"]')).not.toBeNull()
      act(() => poke.click())
      expect(poke.dataset.pokeEffect).toBe('bounce')
      act(() => root.render(face({ livingState: 'drowsy' })))
      expect(host.querySelectorAll('[data-testid="living-face-drowsy"] rect[height="4"]')).toHaveLength(2)
      expect(host.querySelector('button')).toBeNull()
    } finally {
      act(() => root.unmount())
      if (previous === undefined) delete document.documentElement.dataset.motionPreference
      else document.documentElement.dataset.motionPreference = previous
    }
  })

  it('cycles standalone pokes and stops motion when the app switches preference', () => {
    const host = document.createElement('div')
    const root = createRoot(host)
    const previous = document.documentElement.dataset.motionPreference
    try {
      document.documentElement.dataset.motionPreference = 'system'
      act(() => root.render(face({ livingState: 'working', pokeable: true })))
      const button = host.querySelector('button')!
      for (const effect of ['spin', 'bounce', 'nod', 'spin']) {
        act(() => button.click())
        expect(button.dataset.pokeEffect).toBe(effect)
      }
      expect(host.querySelector('[data-living-motion]')).not.toBeNull()
      document.documentElement.dataset.motionPreference = 'reduce'
      act(() => { document.dispatchEvent(new Event(APPEARANCE_READING_CHANGED)) })
      expect(host.querySelector('[data-living-motion]')).toBeNull()
    } finally {
      act(() => root.unmount())
      if (previous === undefined) delete document.documentElement.dataset.motionPreference
      else document.documentElement.dataset.motionPreference = previous
    }
  })
})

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
