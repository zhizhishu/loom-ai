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
    expect(native).toMatch(/\.ln-results,\.ln-transcript\{[^}]*width:min\(100%,800px\);margin-inline:auto/)
    expect(native).toMatch(/\.ln-results,\.ln-transcript\{[^}]*gap:var\(--ln-message-gap\)/)
    expect(native).toMatch(/\.ln-composer-area\{[^}]*width:min\(100%,800px\);margin-inline:auto/)
    expect(native).toMatch(/\.ln-settings-surface\{[^}]*width:min\(860px,100% - 40px\);height:min\(660px,100% - 40px\)/)
    expect(settings).toMatch(/\.ln-settings-list\{[^}]*flex:0 0 232px/)
    expect(settings).toMatch(/\.ln-settings-content\{[^}]*overflow-wrap:anywhere/)
    // 正文与输入同列（含内边距）：桌面 24、1200 下 20、980 下 16、手机 12。
    expect(native).toMatch(/\.ln-results,\.ln-transcript\{[^}]*padding:12px 24px 24px/)
    expect(native).toMatch(/\.ln-composer-area\{[^}]*padding:0 24px 16px/)
    expect(mediaBlocks(native, '@media(max-width:1200px)')).toMatch(
      /\.ln-transcript\{padding-left:20px;padding-right:20px\}\.ln-composer-area\{padding-left:20px;padding-right:20px\}/)
    expect(mediaBlocks(native, '@media(max-width:980px)')).toMatch(
      /\.ln-transcript,\.ln-composer-area\{padding-left:16px;padding-right:16px\}/)
  })

  it('keeps the full-bleed workspace and the workspace menu out of a permanent rail', () => {
    expect(native).toMatch(/\.ln-window-body\{display:flex;flex:1;min-width:0;min-height:0;padding:0\}/)
    expect(native).not.toMatch(/\.ln-rail\{width:64px/)
    // 顶栏不再为已移除的固定竖轨预留偏移。
    expect(native).not.toContain('transform:translateX(32px)')
    expect(mediaBlocks(native, '@media(max-width:800px)')).toMatch(
      /\.ln-frame\[data-sidebar-open=true\]>\.ln-sidebar\{[^}]*inset:0[^}]*width:100%/)
    expect(mediaBlocks(native, '@media(max-width:800px)')).toMatch(
      /\.ln-frame\[data-sidebar-open=true\]>\.ln-conversation,\.ln-frame\[data-sidebar-open=true\]>\.ln-inspector,\.ln-frame\[data-sidebar-open=true\]>\.ln-panel-resize/)
  })

  it('keeps comfortable prose and user bubble limits', () => {
    expect(native).toMatch(/\.ln-message\.is-assistant \.ln-message-body\{[^}]*max-width:min\(44rem,calc\(100% - 36px\)\)/)
    expect(native).toMatch(/\.ln-message\.is-user \.ln-message-content\{[^}]*max-width:min\(30rem,82%\)/)
    // 用户深石墨白字、助手浅灰，均走主题 token（暗色等价高对比）。
    expect(native).toMatch(/\.ln-message\.is-user \.ln-message-content\{[^}]*background:var\(--ln-user-bubble\);color:var\(--ln-user-bubble-text\)/)
    expect(native).toMatch(/\.ln-message\.is-assistant \.ln-message-content[^{]*\.ln-markdown>p\{background:var\(--ln-bubble\)/)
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
    expect(phone).toMatch(/\.ln-transcript\{padding:8px 12px 16px;--ln-message-gap:16px\}/)
    expect(phone).toMatch(/\.ln-message\.is-user\{max-width:90%;margin-inline-start:auto\}/)
    expect(phone).toMatch(/\.ln-composer-area\{padding:0 12px;padding-bottom:max\(8px,env\(safe-area-inset-bottom\)\)\}/)
    expect(phone).toMatch(/\.ln-approval-request\{max-height:min\(46dvh,340px\);overflow:auto\}/)
    // 390px 单行顶栏：与聊天头同为 44px 白底合并为一条，所有顶栏控件保住 44px 触达。
    expect(phone).toMatch(/\.ln-topbar\{height:44px;flex-basis:44px;grid-template-columns:auto minmax\(0,1fr\) auto;padding-inline:4px;gap:0;overflow-x:auto;scrollbar-width:none\}/)
    expect(product).toMatch(/\.ln-topbar\{background:var\(--ln-bg\)\}/)
    expect(phone).toMatch(/\.ln-topbar \.ln-icon-button,\.ln-top-work,\.ln-search-trigger,\.ln-user-button,\.ln-topbar \.ln-update-badge\{min-width:44px;min-height:44px\}/)
    expect(phone).toMatch(/\.ln-portal \.ln-rail \.ln-profile-menu-item\{min-height:44px\}/)
    expect(phone).toMatch(/\.ln-chat-header\{height:44px;flex-basis:44px\}/)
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
    // The row now shares its vertical inset with the full-width disclosure button.
    expect(workspace).toMatch(/\.ln-external-row\{[^}]*padding:4px 0/)
    expect(workspace).toMatch(/\.ln-machine-summary\{[^}]*grid-template-columns:auto minmax\(0,1fr\) auto[^}]*width:100%[^}]*padding:6px 0/)
    expect(workspace).toContain('.ln-machine-summary{padding:8px 0}')
    expect(workspace).toMatch(/\.ln-external-row \.ln-runtime-mark\{width:36px;height:36px;font-size:18px\}/)
  })

  it('removes duplicated legacy account overrides without changing their effective layout', () => {
    expect(settings.match(/\.ln-settings \.member-detail-page\{/g)).toHaveLength(1)
    expect(settings.match(/\.ln-settings \.profile-avatar-button\{/g)).toHaveLength(1)
    expect(settings).toMatch(/\.ln-settings \.member-detail-page\{[^}]*padding:15px/)
    expect(settings).toMatch(/\.ln-settings \.profile-avatar-button\{[^}]*background:var\(--ln-soft-fill\)/)
  })
})
