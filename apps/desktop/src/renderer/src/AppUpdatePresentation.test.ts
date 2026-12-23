import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const settingsStyles = readFileSync(new URL('./about-updates-settings.css', import.meta.url), 'utf8')

function styleBlock(source: string, selector: string): string | null {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return source.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))?.[1] ?? null
}

describe('App update interaction presentation', () => {
  it('keeps the track neutral and uses the dedicated bright-blue fill in every browser engine', () => {
    expect(styleBlock(settingsStyles, '.about-download-progress progress')).toMatch(
      /background:\s*var\(--ln-card\);[^}]*accent-color:\s*var\(--update-progress-fill, var\(--ln-blue\)\)/
    )
    expect(styleBlock(settingsStyles, '.about-download-progress progress::-webkit-progress-bar')).toMatch(
      /background:\s*var\(--ln-card\)/
    )
    expect(styleBlock(settingsStyles, '.about-download-progress progress::-webkit-progress-value')).toMatch(
      /background:\s*var\(--update-progress-fill, var\(--ln-blue\)\)/
    )
    expect(styleBlock(settingsStyles, '.about-download-progress progress::-moz-progress-bar')).toMatch(
      /background:\s*var\(--update-progress-fill, var\(--ln-blue\)\)/
    )
  })

})
