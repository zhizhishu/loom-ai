// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultBotAvatar } from './default-bot-avatar'
import type { BotLivingState, OpenBotAvatarProps } from './OpenBotAvatar'
import { ORGANIC_AVATAR_PATHS, type OrganicAvatarShape } from './open-bot-avatar-catalog'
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
  const face = (props: Partial<OpenBotAvatarProps> = {}) => createElement(OpenBotAvatar, {
    agentId: 'pi', label: 'Pi', definition: primary.shape.definition, color: primary.color, organic: primary.organic, ...props
  })

  it('keeps the primary silhouette and its satellite without a forehead stripe or SMIL', () => {
    const html = renderToStaticMarkup(face({ idleAnimated: true }))
    expect(primary.color).toBe('#ec4899')
    expect(primary.organic).toMatchObject({ shape: 'loom', color: '#ec4899' })
    expect(html).toContain('class="rok-orb-satellite"')
    expect(html).not.toContain('M21 27Q39')
    expect(html).not.toContain('animateTransform')
    expect(html).not.toContain('data-living-motion')
    expect(html.match(/height="26.4"/g)).toHaveLength(2)
  })

  it('renders all 22 silhouettes with a calibrated, finite face transform', () => {
    const shapes = Object.keys(ORGANIC_AVATAR_PATHS) as OrganicAvatarShape[]
    expect(shapes).toHaveLength(22)
    for (const shape of shapes) {
      const html = renderToStaticMarkup(face({ organic: { ...primary.organic, shape } }))
      expect(html).toContain(`data-organic-shape="${shape}"`)
      expect(html).toContain(`d="${ORGANIC_AVATAR_PATHS[shape]}"`)
      expect(html).toMatch(/data-testid="living-face-idle"[^>]*transform="translate\(\d+ \d+\) scale\(0\.\d+\)"/)
      expect(html).not.toMatch(/NaN|undefined|animateTransform|linearGradient/)
      expect(html.match(/<radialGradient /g)).toHaveLength(2)
      expect(html.match(/<rect /g)).toHaveLength(2)
    }
  })

  it.each(['idle', 'listening', 'working', 'streaming', 'blocked'] as const)(
    'keeps two eyes and two gradients with soft cheeks in %s', livingState => {
      const html = renderToStaticMarkup(face({ livingState }))
      expect(html.match(/<ellipse [^>]*fill="#ff8ec6" fill-opacity="0.26"/g)).toHaveLength(2)
      expect(html.match(/<rect /g)).toHaveLength(2)
      expect(html.match(/height="26.4" rx="6"/g)).toHaveLength(2)
      expect(html.match(/<radialGradient /g)).toHaveLength(2)
    }
  )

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

  it('batches the latest pointer position for both avatars and recenters on blur', () => {
    const host = document.createElement('div')
    const root = createRoot(host)
    const listen = vi.spyOn(window, 'addEventListener')
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(7)
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    const move = (clientX: number) => window.dispatchEvent(new PointerEvent('pointermove', { clientX, clientY: 20 }))
    try {
      act(() => root.render(createElement('div', null,
        face({ idleAnimated: true, followPointer: true }), face({ livingState: 'working' }))))
      expect(listen.mock.calls.filter(([type]) => type === 'pointermove')).toHaveLength(1)
      const [left, right] = host.querySelectorAll('svg')
      const bounds = vi.spyOn(left, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 40, 40))
      vi.spyOn(right, 'getBoundingClientRect').mockReturnValue(new DOMRect(200, 0, 40, 40))
      const eyes = host.querySelectorAll<SVGGElement>('.ln-living-gaze')
      const body = left.querySelector<SVGGElement>('.ln-living-body')!
      move(300)
      move(120)
      expect(frame).toHaveBeenCalledTimes(1)
      expect(bounds).not.toHaveBeenCalled()
      frame.mock.calls[0][0](0)
      expect(bounds).toHaveBeenCalledTimes(1)
      expect(eyes[0].style.transform).toContain('translate3d(3.8px,')
      expect(eyes[1].style.transform).toContain('translate3d(-3.8px,')
      expect(body.style.transform).toContain('translate3d(1.1px,')
      move(200)
      window.dispatchEvent(new Event('blur'))
      expect(cancel).toHaveBeenCalledWith(7)
      expect(eyes[0].style.transform).toBe('')
      expect(body.style.transform).toBe('')
    } finally {
      act(() => root.unmount())
      vi.restoreAllMocks()
    }
  })

  it('stops tracking on opt-out, still previews, reduced motion and unmount', () => {
    const host = document.createElement('div')
    const root = createRoot(host)
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(8)
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
    const move = () => window.dispatchEvent(new PointerEvent('pointermove', { clientX: 100, clientY: 50 }))
    const live = { idleAnimated: true, followPointer: true }
    try {
      act(() => root.render(face(live)))
      move()
      frame.mock.calls[0][0](0)
      const eyes = host.querySelector<SVGGElement>('.ln-living-gaze')!
      expect(eyes.style.transform).not.toBe('')
      frame.mockClear()
      for (const disabled of [{ followPointer: false }, { still: true }, { reducedMotion: true }, { idleAnimated: false }]) {
        act(() => root.render(face({ ...live, ...disabled })))
        move()
        expect(frame).not.toHaveBeenCalled()
        expect(eyes.style.transform).toBe('')
      }
      act(() => root.render(face(live)))
      move()
      act(() => root.render(null))
      expect(cancel).toHaveBeenCalledWith(8)
      move()
      expect(frame).toHaveBeenCalledTimes(1)
    } finally {
      act(() => root.unmount())
      vi.restoreAllMocks()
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

  it('mounts the catalog face without organic and updates its engine mood from the living state', () => {
    const primary = defaultBotAvatar('pi', true)!
    const host = document.createElement('div')
    const root = createRoot(host)
    const render = (props: Partial<OpenBotAvatarProps>) => act(() => root.render(createElement(OpenBotAvatar, {
      definition: primary.shape.definition, color: primary.color, label: 'Pi', ...props
    })))
    try {
      render({ livingState: 'finished' })
      const catalog = host.querySelector('.ln-living-catalog')
      expect(catalog?.getAttribute('data-bot-shape')).toBe('ghost')
      expect(catalog?.getAttribute('data-bot-color')).toBe('#ec4899')
      expect(host.querySelector('[data-organic-shape]')).toBeNull()
      expect(mountAvatar).toHaveBeenCalledWith(catalog, expect.objectContaining({
        definition: primary.shape.definition, color: '#ec4899', mood: 'happy'
      }))
      const { update } = mountAvatar.mock.results[0].value
      for (const livingState of ['thinking', 'working', 'searching', 'spawning'] as const) {
        render({ livingState })
        expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ mood: 'thinking' }))
      }
      render({ livingState: 'waiting' })
      expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ mood: 'idle' }))
      render({ livingState: 'thinking', motion: 'happy' })
      expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ mood: 'happy' }))
      expect(mountAvatar).toHaveBeenCalledTimes(1)
    } finally {
      act(() => root.unmount())
    }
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
