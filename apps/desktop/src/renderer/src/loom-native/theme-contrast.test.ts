import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync('apps/desktop/src/renderer/src/loom-native/native.css', 'utf8')

type Tokens = Record<string, string>
const decls = (body: string): Tokens => Object.fromEntries([...body.matchAll(/(--ln-[\w-]+)\s*:\s*([^;]+)/g)].map(m => [m[1]!, m[2]!.trim()] as const))
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ selector: m[1]!.trim(), body: m[2]! }))
const themeBlock = (night: boolean): Tokens => Object.assign({}, ...rules
  .filter(r => r.selector.includes('.ln-app') && r.selector.includes('.ln-portal') && r.selector.includes('data-theme=night') === night)
  .map(r => decls(r.body)))
const day = themeBlock(false)
const night = { ...day, ...themeBlock(true) }

const resolve = (value: string, tokens: Tokens): string => {
  let out = value.trim()
  for (let i = 0; i < 8 && out.includes('var('); i++) out = out.replace(/var\((--ln-[\w-]+)\)/g, (_, name: string) => tokens[name] ?? '')
  if (!/^(?:#[0-9a-f]{3}|#[0-9a-f]{6})$/i.test(out)) throw new Error(`unresolved non-hex token: ${value} -> ${out}`)
  return out
}
const channel = (value: number): number => { const s = value / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
const luminance = (hex: string): number => {
  const h = hex.length === 4 ? hex.slice(1).replace(/./g, '$&$&') : hex.slice(1)
  const [r, g, b] = [0, 2, 4].map(i => channel(parseInt(h.slice(i, i + 2), 16))) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

const declValues = (body: string, prop: string): string[] =>
  [...body.matchAll(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'g'))].map(m => m[1]!.trim())
const solidFocusRing = (body: string): boolean => {
  const outline = declValues(body, 'outline').at(-1)
  if (outline && /\bsolid\b/.test(outline) && /var\(--ln-focus\)/.test(outline) && !/color-mix|transparent/.test(outline)) return true
  const outer = declValues(body, 'box-shadow').at(-1)?.split(',').at(-1)?.trim() ?? ''
  return /var\(--ln-focus\)/.test(outer) && !/color-mix|transparent/.test(outer)
}
const borderColor = (body: string, fallback: string): string => {
  let color = fallback
  for (const m of body.matchAll(/(?:^|;)\s*(border|border-color)\s*:\s*([^;]+)/g)) {
    const v = m[2]!.trim()
    if (m[1] === 'border') { if (/\bsolid\b/.test(v)) color = v.replace(/^.*?\bsolid\s+/, '').trim() } else color = v
  }
  return color
}

const checkboxRules = rules.filter(r => r.selector.includes('input[type="checkbox"]'))
const uncheckedRules = checkboxRules.filter(r => !/:(?:checked|hover|disabled|focus-visible)|::after/.test(r.selector.replace(/:not\([^)]*\)/g, '')))
const baseCheckbox = uncheckedRules.find(r => !r.selector.includes('data-theme') && /(?:^|;)\s*border\s*:/.test(r.body))!
const nightCheckbox = uncheckedRules.filter(r => r.selector.includes('data-theme=night'))

describe('native.css theme contrast and control affordances', () => {
  for (const [name, tokens] of Object.entries({ day, night })) {
    it(`${name}: copy, primary actions and focus meet 4.5:1; control borders meet 3:1`, () => {
      const surfaces = ['bg', 'card', 'side', 'hover', 'chrome', 'selected', 'elevated', 'bubble'].map(s => resolve(tokens[`--ln-${s}`]!, tokens))
      for (const key of ['text', 'muted', 'accent', 'focus']) {
        const fg = resolve(tokens[`--ln-${key}`]!, tokens)
        for (const bg of surfaces) expect(contrast(fg, bg), `${name} --ln-${key} on ${bg}`).toBeGreaterThanOrEqual(4.5)
      }
      expect(contrast(resolve(tokens['--ln-primary-text']!, tokens), resolve(tokens['--ln-primary']!, tokens)), `${name} action label`).toBeGreaterThanOrEqual(4.5)
      // 用户气泡深石墨白字、助手气泡浅灰，日夜都保持高对比且不与纸面同色。
      expect(contrast(resolve(tokens['--ln-user-bubble-text']!, tokens), resolve(tokens['--ln-user-bubble']!, tokens)), `${name} user bubble text`).toBeGreaterThanOrEqual(4.5)
      expect(resolve(tokens['--ln-bubble']!, tokens)).not.toBe(resolve(tokens['--ln-bg']!, tokens))
      expect(resolve(tokens['--ln-user-bubble']!, tokens)).not.toBe(resolve(tokens['--ln-bubble']!, tokens))
      expect(contrast(resolve(tokens['--ln-text']!, tokens), resolve(tokens['--ln-selected']!, tokens)), `${name} profile initial`).toBeGreaterThanOrEqual(4.5)
      expect(baseCheckbox.body).toMatch(/\bborder\s*:\s*[^;]*\bsolid\b/)
      const baseColor = borderColor(baseCheckbox.body, '')
      const nightColor = nightCheckbox.reduce((color, rule) => borderColor(rule.body, color), baseColor)
      expect(baseColor).toBe('var(--ln-muted)')
      expect(nightColor).toBe('var(--ln-muted)')
      const bg = resolve(tokens['--ln-bg']!, tokens)
      expect(contrast(resolve(tokens['--ln-muted']!, tokens), bg)).toBeGreaterThanOrEqual(3)
    })
  }

  it('pairs the primary fill and ink for both actions and checked switches', () => {
    const product = readFileSync('apps/desktop/src/renderer/src/loom-native/product.css', 'utf8')
    expect(product).toMatch(/\.ln-action\.is-primary[^{]*\{[^}]*background:var\(--ln-primary\)[^}]*color:var\(--ln-primary-text\)/)
    expect(product).toMatch(/\.ln-toggle\[aria-checked=true\][^{]*\{[^}]*background:var\(--ln-primary\)/)
    expect(product).toMatch(/\.ln-toggle\[aria-checked=true\]>i[^{]*\{[^}]*background:var\(--ln-primary-text\)/)
  })

  it('ordinary button :focus-visible paints a solid --ln-focus outer ring', () => {
    const focusRules = rules.filter(r => r.selector.includes('button:focus-visible'))
    expect(focusRules.some(r => solidFocusRing(r.body))).toBe(true)
  })

  it('keeps composer focus and message actions visible in the night theme', () => {
    const composerFocus = rules.find(r => r.selector === '.ln-composer:focus-within')
    expect(composerFocus).toBeTruthy()
    expect(borderColor(composerFocus!.body, '')).toBe('var(--ln-focus)')
    expect(rules.some(r => r.selector.includes('.ln-search-field:focus-within') && r.body.includes('inset'))).toBe(false)
    const actions = rules.find(r => r.selector.includes('.ln-message:focus-within .ln-message-actions'))
    expect(actions?.body).toMatch(/opacity\s*:\s*1/)
    const nightFocus = resolve(night['--ln-focus']!, night)
    expect(contrast(nightFocus, resolve(night['--ln-bg']!, night))).toBeGreaterThanOrEqual(4.5)
    expect(contrast(nightFocus, resolve(night['--ln-side']!, night))).toBeGreaterThanOrEqual(4.5)
  })

  it('rejects near-surface contrast and translucent focus-ring counterexamples', () => {
    expect(contrast('#777777', '#888888')).toBeLessThan(4.5)
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5)
    expect(solidFocusRing('box-shadow:0 0 0 4px color-mix(in srgb,var(--ln-focus) 55%,transparent)')).toBe(false)
    expect(solidFocusRing('outline:2px solid var(--ln-focus)')).toBe(true)
  })
})
