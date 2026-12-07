import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { wheelDetent } from './host-services'

describe('computer wheel detents', () => {
  it('sends one bounded detent per scroll direction', () => {
    // Scrolling down (deltaY > 0) is one detent toward the user, up is one away.
    expect(wheelDetent(120)).toBe(-1)
    expect(wheelDetent(1)).toBe(-1)
    expect(wheelDetent(-120)).toBe(1)
    expect(wheelDetent(-1)).toBe(1)
  })

  it('never forwards the device pixel magnitude', () => {
    // Wheel deltas differ per mouse, trackpad, deltaMode and browser zoom; the wire
    // contract only promises notches, so every magnitude collapses to +/-1.
    for (const deltaY of [0.5, 3, 53, 100, 120, 4_000]) expect(wheelDetent(deltaY)).toBe(-1)
    for (const deltaY of [-0.5, -3, -53, -100, -120, -4_000]) expect(wheelDetent(deltaY)).toBe(1)
  })

  it('ignores an event with no usable vertical delta', () => {
    for (const deltaY of [0, -0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(wheelDetent(deltaY)).toBe(0)
    }
  })

  // No DOM harness in this suite, so the panel's own use of the mapping is pinned
  // where it lives, next to the collision-free screen-point mapping it depends on.
  it('is the only wheel delta the takeover panel sends', () => {
    const source = readFileSync(new URL('./ComputerPanel.tsx', import.meta.url), 'utf8')
    const wheel = source.slice(source.indexOf('const wheel = (event: WheelEvent) => {'), source.indexOf("target.addEventListener('wheel'"))
    expect(wheel).toContain('const detent = wheelDetent(event.deltaY)')
    expect(wheel).toContain('delta: detent')
    expect(wheel).not.toContain('120')
    expect(source).not.toContain('deltaY > 0 ? -120 : 120')
  })
})
