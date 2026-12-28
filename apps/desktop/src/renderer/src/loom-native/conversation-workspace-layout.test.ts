import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (name: string): string => readFileSync(`apps/desktop/src/renderer/src/loom-native/${name}`, 'utf8')
const native = read('native.css')
const product = read('product.css')
const settings = read('settings-page.css')
const workspace = read('settings-workspace.css')

const mediaBlocks = (css: string, query: string): string => {
  const blocks: string[] = []
  for (let at = css.indexOf(query); at !== -1; at = css.indexOf(query, at + 1)) {
    const open = css.indexOf('{', at)
    if (open === -1) continue
    let depth = 0
    for (let index = open; index < css.length; index++) {
      if (css[index] === '{') depth++
      else if (css[index] === '}' && --depth === 0) { blocks.push(css.slice(open + 1, index)); break }
    }
  }
  return blocks.join('\n')
}

describe('large-screen conversation column', () => {
  it('aligns the transcript column with the composer and the settings track', () => {
    expect(native).toMatch(/\.ln-results,\.ln-transcript\{[^}]*width:min\(100%,1040px\);margin-inline:auto/)
    expect(native).toMatch(/\.ln-results,\.ln-transcript\{[^}]*gap:var\(--ln-message-gap\)/)
    expect(native).toMatch(/\.ln-composer-area\{[^}]*width:min\(100%,1040px\);margin-inline:auto/)
    expect(settings).toMatch(/\.ln-settings-content\{[^}]*max-width:1040px/)
    expect(mediaBlocks(native, '@media(max-width:980px)')).toMatch(
      /\.ln-transcript,\.ln-composer-area\{padding-left:16px;padding-right:16px\}/)
  })

  it('keeps comfortable prose and user bubble limits', () => {
    expect(native).toMatch(/\.ln-message\.is-assistant \.ln-message-body\{[^}]*max-width:min\(44rem,calc\(100% - 36px\)\)/)
    expect(native).toMatch(/\.ln-message\.is-user \.ln-message-content\{[^}]*max-width:min\(26rem,80%\)/)
    expect(native).not.toContain('.ln-message.is-user .ln-markdown{font-size:14px;line-height:1.625}')
  })

  it('keeps wide tables, code and bubble actions scrollable or reachable', () => {
    expect(native).toMatch(/\.ln-markdown table\{[^}]*display:block;overflow:auto;max-width:100%/)
    expect(native).toMatch(/\.ln-markdown pre\{[^}]*overflow:auto/)
    expect(native).toMatch(/\.ln-message:hover \.ln-message-actions,\.ln-message:focus-within \.ln-message-actions\{opacity:1\}/)
    expect(native).toMatch(/\.ln-message\.is-group-start \.ln-message-actions,\.ln-message\.is-group-middle \.ln-message-actions\{[^}]*position:absolute/)
  })

  it('keeps the 320/390 phone and landscape rules intact', () => {
    const phone = mediaBlocks(native, '@media(max-width:520px)')
    expect(phone).toMatch(/\.ln-transcript\{padding:4px 12px 16px;--ln-message-gap:16px\}/)
    expect(phone).toMatch(/\.ln-message\.is-user\{max-width:90%;margin-inline-start:auto\}/)
    expect(phone).toMatch(/\.ln-composer-area\{padding:0 8px;padding-bottom:max\(8px,env\(safe-area-inset-bottom\)\)\}/)
    expect(phone).toMatch(/\.ln-approval-request\{max-height:min\(46dvh,340px\);overflow:auto\}/)
    for (const [, width] of phone.matchAll(/min-width\s*:\s*([0-9]*\.?[0-9]+)px/gi)) expect(Number(width)).toBeLessThanOrEqual(390)
  })
})

describe('sidebar row hierarchy', () => {
  it('quiets the repeated primary badge while keeping status affordances', () => {
    expect(native).toMatch(/\.ln-primary-copy strong em\{[^}]*color:var\(--ln-muted\)/)
    expect(native).not.toMatch(/\.ln-primary-copy strong em\{[^}]*background:/)
    for (const selector of ['.ln-row-status', '.ln-working-dot', '.ln-unread-dot', '.ln-row-status em']) {
      expect(native).toContain(selector + '{')
    }
  })

  it('deduplicates fixed avatar geometry in the shared product sheet', () => {
    expect(product.match(/flex:0 0 var\(--ln-avatar-size\)/g)).toHaveLength(1)
  })
})

describe('settings alignment', () => {
  it('matches the external engine rows to the built-in runtime mark column', () => {
    expect(workspace).toMatch(/\.ln-external-row\{[^}]*padding:9px 0/)
    expect(workspace).toMatch(/\.ln-external-row \.ln-runtime-mark\{width:36px;height:36px;font-size:18px\}/)
  })

  it('removes duplicated legacy account overrides without changing their effective layout', () => {
    expect(settings.match(/\.ln-settings \.member-detail-page\{/g)).toHaveLength(1)
    expect(settings.match(/\.ln-settings \.profile-avatar-button\{/g)).toHaveLength(1)
    expect(settings).toMatch(/\.ln-settings \.member-detail-page\{[^}]*padding:15px/)
    expect(settings).toMatch(/\.ln-settings \.profile-avatar-button\{[^}]*background:var\(--ln-soft-fill\)/)
  })
})
