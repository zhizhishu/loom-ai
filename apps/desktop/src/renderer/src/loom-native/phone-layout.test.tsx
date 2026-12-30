/**
 * 工兵单 C：iPhone 390×844 手机网页（浏览器 + PWA 资产）的静态契约。
 *
 * 这里钉三件事，跑在真机仿真之前：
 *  1) index.html / manifest / 四个图标文件齐备且互相一致（添加主屏入口）；
 *  2) loom-native 的 native.css / product.css 给出五条流程（看群、任务进度、
 *     发指令、批准、看附件）在 ≤520 窄屏与刘海/圆点条安全区下的规则，
 *     且已退役的 shell 选择器没有回流进来；
 *  3) 这些规则要落到真 DOM 钩子上：待批准卡与消息附件卡在 ConversationView
 *     静态渲染里存在，composer 仍是唯一的发送入口。
 *
 * 真实点击、真实授权回执、真实附件读取需要 Runtime/Host，本文件不合成；
 * 那部分由 scripts/lib/host-web-phone-loom.test.mjs 用真 Host + 无头 Chrome 跑。
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync, statSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { ActionApprovalView, ThreadMessageAttachmentView } from '@contracts'
import type { AgentProfile, ConversationItem, ThreadSnapshot } from './types'
import { ConversationView } from './ConversationView'
import { PairedDeviceRow, type PairedDeviceView } from './PairedDevicesSection'

vi.mock('../MemberAvatar', async () => {
  const { createElement: h } = await import('react')
  return { MemberAvatar: vi.fn((props: { agentId: string }) => h('span', { className: 'member-avatar', 'data-agent': props.agentId })) }
})

const root = new URL('../../../../../../', import.meta.url)
const read = (relative: string): string => readFileSync(new URL(relative, root), 'utf8')
const nativeCss = read('apps/desktop/src/renderer/src/loom-native/native.css')
const productCss = read('apps/desktop/src/renderer/src/loom-native/product.css')
const settingsCss = read('apps/desktop/src/renderer/src/loom-native/settings-page.css')
const primitivesCss = read('apps/desktop/src/renderer/src/loom-native/settings-primitives.css')

/** 只抽 `@media(max-width:520px)` 这一层，避免用「全文件出现过」冒充「窄屏生效」。 */
function phoneBlocks(css: string): string {
  return mediaBlocks(css, '@media(max-width:520px)')
}

/** 抽某一层 `@media(...)` 的全部块（同名媒体查询可能分好几段写）。 */
function mediaBlocks(css: string, query: string): string {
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
const phone = phoneBlocks(nativeCss) + '\n' + phoneBlocks(productCss)
const settingsPhone = mediaBlocks(settingsCss, '@media(max-width:760px)')

/** Every @media span, so a phone test can include only layers that still apply at 390px. */
function mediaSpans(css: string): Array<{ start: number; open: number; end: number; query: string }> {
  const spans: Array<{ start: number; open: number; end: number; query: string }> = []
  for (const match of css.matchAll(/@media([^{]+)\{/g)) {
    const start = match.index ?? 0, open = start + match[0].length - 1
    let depth = 0
    for (let index = open; index < css.length; index++) {
      if (css[index] === '{') depth++
      else if (css[index] === '}' && --depth === 0) { spans.push({ start, open, end: index + 1, query: match[1] }); break }
    }
  }
  return spans
}

/** A width media layer applies at 390px when every min/max bound includes it. */
function mediaAppliesAt390(query: string): boolean {
  const bounds = [...query.matchAll(/(min|max)-width\s*:\s*([0-9]*\.?[0-9]+)px/gi)]
  if (!bounds.length) return false
  return bounds.every(([, kind, value]) => kind === 'min' ? 390 >= Number(value) : 390 <= Number(value))
}

/** Base rules plus media layers whose width bounds still include 390px; desktop-only media stays out. */
function phoneApplicableCss(css: string): string {
  const spans = mediaSpans(css)
  let base = css
  for (const span of [...spans].sort((left, right) => right.start - left.start)) base = base.slice(0, span.start) + base.slice(span.end)
  const narrow = spans.filter(span => mediaAppliesAt390(span.query))
    .map(span => css.slice(span.open + 1, span.end - 1))
  return [base, ...narrow].join('\n')
}

describe('PWA entry in the production Web shell', () => {
  const html = read('apps/web/index.html')

  it('links the manifest, the touch icon and the iOS home-screen metas from index.html', () => {
    expect(html).toContain('<link rel="manifest" href="./manifest.webmanifest"')
    expect(html).toContain('<link rel="apple-touch-icon" href="./loom-icon-192.png"')
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes"')
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="LOOM"')
    expect(html).toContain('<meta name="theme-color"')
    // 刘海机型必须让内容铺到安全区外，再由 CSS 的 env() 让出可读区。
    expect(html).toContain('viewport-fit=cover')
    expect(html).toMatch(/<meta name="viewport" content="width=device-width, initial-scale=1\.0[^"]*"/)
    // 保留既有图标与单入口脚本，不因为加 manifest 改动启动合同。
    expect(html).toContain('<link rel="icon" type="image/png" href="./loom-favicon-9bd461c1.png"')
    expect(html).toContain('src="/src/main.tsx"')
  })

  it('declares a standalone-installable manifest whose icons exist at the declared sizes', () => {
    const manifest = JSON.parse(read('apps/web/public/manifest.webmanifest')) as {
      name: string; short_name: string; start_url: string; scope: string; display: string
      icons: { src: string; sizes: string; type: string; purpose: string }[]
    }
    expect(manifest.name).toBe('LOOM')
    expect(manifest.short_name).toBe('LOOM')
    expect(manifest.start_url).toBe('/')
    expect(manifest.scope).toBe('/')
    expect(manifest.display).toBe('standalone')
    const purposes = manifest.icons.map(icon => `${icon.sizes}/${icon.purpose}`)
    for (const wanted of ['192x192/any', '512x512/any', '192x192/maskable', '512x512/maskable']) expect(purposes).toContain(wanted)
    for (const icon of manifest.icons) {
      expect(icon.type).toBe('image/png')
      expect(icon.src.startsWith('/')).toBe(true)
      const file = new URL(`apps/web/public${icon.src}`, root)
      expect(statSync(file).size).toBeGreaterThan(1024)
      const png = readFileSync(file)
      // PNG signature + IHDR: the declared size is the real pixel size, not a rename.
      expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)]
      expect(`${width}x${height}`).toBe(icon.sizes)
    }
  })
})

describe('phone CSS keeps the five flows usable at 390x844', () => {
  it('lets the notch and home bar through on the shell and the fixed notice', () => {
    for (const inset of ['top', 'right', 'bottom', 'left']) {
      expect(nativeCss).toMatch(new RegExp(`\\.ln-app\\{[^}]*padding-${inset}:env\\(safe-area-inset-${inset},0px\\)`))
    }
    expect(nativeCss).toMatch(/\.ln-notice\{bottom:calc\(30px \+ env\(safe-area-inset-bottom,0px\)\)\}/)
  })

  it('keeps one overlay column instead of squeezing three panes below 800px', () => {
    const narrow = nativeCss.slice(nativeCss.indexOf('@media(max-width:800px)'))
    expect(narrow).toMatch(/\.ln-sidebar\{position:absolute/)
    expect(nativeCss).toMatch(/\.ln-frame\[data-inspector-overlay\]\s*>\s*\.ln-inspector\s*\{[^}]*position:\s*absolute[^}]*inset:\s*0 0 0 auto/)
    // 手机层只是在覆盖显示之上补宽度，不新增第二套三栏。
    expect(phoneBlocks(nativeCss)).not.toContain('.ln-inspector{width:var(--ln-inspector)')
  })

  it('opens the narrow sidebar as the full frame and keeps the old rail out of the body', () => {
    // 旧固定轨道已退役：.ln-window-body 只包 .ln-frame（桌面侧栏仍在 frame 内作为列）。
    expect(nativeCss).toMatch(/\.ln-window-body\{display:flex;flex:1;min-width:0;min-height:0;padding:0\}/)
    expect(nativeCss).not.toMatch(/\.ln-rail\{width:64px/)
    // 不画装饰性的窗口按钮。
    expect(nativeCss).not.toContain('.ln-traffic-lights')
    const narrow = mediaBlocks(nativeCss, '@media(max-width:800px)')
    // 打开时侧栏占满 frame，聊天/检查器/分隔条全部撤出布局，不能聚焦、不残留半个屏幕。
    expect(narrow).toMatch(/\.ln-frame\[data-sidebar-open=true\]>\.ln-sidebar\{[^}]*inset:0[^}]*width:100%[^}]*flex:1 1 100%[^}]*border-radius:0/)
    expect(narrow).toMatch(/\.ln-frame\[data-sidebar-open=true\]>\.ln-conversation,\.ln-frame\[data-sidebar-open=true\]>\.ln-inspector,\.ln-frame\[data-sidebar-open=true\]>\.ln-panel-resize,\.ln-frame\[data-sidebar-open=true\]>\.ln-setup-checklist\{display:none\}/)
    // 浮层菜单里的轨道按钮复用文字行：横向撑满，有文字高度，不再是 64px 几何。
    expect(nativeCss).toContain('.ln-rail .ln-icon{width:16px;height:16px}')
    expect(nativeCss).toMatch(/\.ln-rail \.ln-profile-menu-item\{width:100%;justify-content:flex-start\}/)
    expect(nativeCss).toMatch(/\.ln-rail-bottom\{display:flex;flex-direction:column;gap:2px/)
  })

  it('keeps the conversation and settings surfaces inside a 390px page boundary', () => {
    // 会话：外壳先裁掉横向溢出，消息列自身也能收缩，长内容留在各自的滚动区。
    expect(nativeCss).toMatch(/\.ln-app\{[^}]*overflow:hidden[^}]*min-width:0/)
    expect(nativeCss).toMatch(/\.ln-frame\{[^}]*min-width:0;min-height:0;overflow:hidden/)
    expect(nativeCss).toMatch(/\.ln-conversation\{[^}]*min-width:0;min-height:0[^}]*overflow:hidden/)
    expect(phone).toMatch(/\.ln-transcript\s*\{[^}]*padding:\s*8px 12px 16px[^}]*--ln-message-gap:\s*16px/)
    expect(nativeCss).toMatch(/\.ln-transcript\s*\{[^}]*gap:\s*var\(--ln-message-gap\)/)
    expect(phone).toMatch(/\.ln-message\.is-user\s*\{(?=[^}]*max-width:\s*90%)(?=[^}]*margin-inline-start:\s*auto)/)

    // 设置：760px 以下改上下两段，正文自己滚动；行 copy 可收缩，不把 390 撑宽。
    expect(settingsCss).toMatch(/\.ln-settings\{[^}]*min-width:0/)
    expect(settingsCss).toMatch(/\.ln-settings-body\{[^}]*min-width:0;[^}]*overflow:auto/)
    expect(primitivesCss).toMatch(/\.ln-settings-row-copy\s*\{[^}]*min-width:\s*0/)
    expect(settingsPhone).toMatch(/\.ln-settings\{[^}]*flex-direction:column/)
    // 旧的 38vh 竖列表封顶已退役：手机收起态只占一行，设置根能在窗口里收缩，
    // 正文仍是唯一的独立滚动区，不是整页跟着内容滚。
    expect(settingsPhone).not.toContain('max-height:38vh')
    expect(settingsCss).toMatch(/\.ln-settings\{[^}]*flex:1;[^}]*min-height:0/)
    expect(settingsPhone).toMatch(/\.ln-settings-list\{[^}]*width:auto;[^}]*overflow:visible/)
    expect(settingsPhone).toMatch(/\.ln-settings-body\{[^}]*min-height:0/)
    expect(settingsPhone).toMatch(/\.ln-settings-body\{[^}]*padding:18px 14px 40px/)

    // 两个当前电话层里没有超过 390 的固定 min-width；94px 的 inspector select 也在内。
    for (const layer of [phone, settingsPhone]) {
      for (const [, width] of layer.matchAll(/min-width\s*:\s*([0-9]*\.?[0-9]+)px/gi)) expect(Number(width)).toBeLessThanOrEqual(390)
    }

    // Host Web 入口挂当前 LoomApp，不再加载旧移动壳或旧设置壳。
    // 只检查 import/JSX 结构：源码注释可以提到退役组件，但不能真的引入或渲染它。
    const webEntry = read('apps/web/src/main.tsx')
    expect(webEntry).toMatch(/import\(\s*['"][^'"]*loom-native\/LoomApp['"]\s*\)|import\s*\{[^}]*\bLoomApp\b[^}]*\}\s*from\s*['"][^'"]*loom-native\/LoomApp['"]/)
    expect(webEntry).toMatch(/<(?:LoomApp|App)\b/)
    expect(webEntry).not.toMatch(/^\s*import\b[^\n]*\bBusinessApp\b/mu)
    expect(webEntry).not.toMatch(/<BusinessApp(?:\s|\/?>)/u)
    expect(webEntry).not.toMatch(/^\s*import\b[^\n]*mobile-settings\.css/mu)
  })

  it('rejects a 500px fixed minimum in any rule that applies to a 390px phone', () => {
    const fixedMinWidths = (css: string): number[] => [...css.matchAll(/(?:^|[;{])\s*min-width\s*:\s*([0-9]*\.?[0-9]+)px/gi)].map(match => Number(match[1]))
    // Synthetic proof: an unconditional rule and a spaced narrow-media declaration are both caught.
    expect(fixedMinWidths(phoneApplicableCss('.ln-phone{min-width: 500px}'))).toEqual([500])
    expect(fixedMinWidths(phoneApplicableCss('@media(max-width:700px){.ln-phone{min-width: 500px}}'))).toEqual([500])
    // 390px exactly is inside a min-width layer, and decimal thresholds are dimensions not integers.
    expect(fixedMinWidths(phoneApplicableCss('@media(min-width:390px){.ln-phone{min-width: 500.5px}}'))).toEqual([500.5])
    expect(fixedMinWidths(phoneApplicableCss('@media(max-width:500.5px){.ln-phone{min-width: 500.5px}}'))).toEqual([500.5])
    // A desktop-only layer must not create a false positive.
    expect(fixedMinWidths(phoneApplicableCss('@media(min-width:801px){.ln-phone{min-width: 500px}}'))).toEqual([])
    expect(fixedMinWidths(phoneApplicableCss('@media(min-width:500.5px){.ln-phone{min-width: 500.5px}}'))).toEqual([])
    expect(fixedMinWidths('@container (min-width:500px){.ln-panel{gap:8px}}')).toEqual([])
    const sheets = [nativeCss, productCss, settingsCss, primitivesCss, read('apps/desktop/src/renderer/src/loom-native/memory-native.css'), read('apps/desktop/src/renderer/src/loom-native/bot-board.css')]
    for (const sheet of sheets) {
      for (const width of fixedMinWidths(phoneApplicableCss(sheet))) expect(width).toBeLessThanOrEqual(390)
    }
  })

  it('keeps the collaboration board single-column on a 390x844 phone and wraps a Core wait reason', () => {
    // 协作面板自带 700px 窄屏层；390 宽落在这层里，先抽出来再断言，不用「全文件出现过」冒充窄屏生效。
    const boardCss = read('apps/desktop/src/renderer/src/loom-native/bot-board.css')
    const boardNarrow = boardCss.slice(boardCss.indexOf('@media (max-width: 700px)'))
    expect(boardNarrow).toContain('.ln-board-columns { grid-template-columns: minmax(0, 1fr); }')
    expect(boardNarrow).toContain('.ln-board-wait-summary { flex-basis: 100%; }')
    expect(boardCss).toMatch(/\.ln-bot-board \{[^}]*overflow: auto/)
    // 等待原因的长 summary 在窄卡里换行并夹两行，不靠固定宽度撑出横向滚动。
    expect(boardCss).toMatch(/\.ln-board-wait-summary \{[^}]*overflow-wrap: anywhere/)
    expect(boardCss).toMatch(/\.ln-board-wait-label \{[^}]*max-width: 100%/)
    // 触达目标保持 44px；除按钮的 44px 触达宽之外没有别的 px 最小宽能把 390 撑破。
    expect(boardCss).toContain('min-height: 44px')
    const fixedWidths = [...boardCss.matchAll(/min-width: (\d+)px/g)].map(match => Number(match[1]))
    expect(fixedWidths.length).toBeGreaterThan(0)
    expect(fixedWidths.every(width => width <= 44)).toBe(true)
  })

  it('covers 看群 / 任务进度 / 发指令 / 批准 / 看附件 in the 520px layer', () => {
    // 看群：身份胶囊能把标题让出去（不撑破 340px 的群头），工作根在手机只留图标。
    expect(phone).toMatch(/\.ln-identity-pill\s*\{[^}]*flex:\s*0 1 auto[^}]*min-width:\s*0/)
    const at390 = phoneApplicableCss(nativeCss) + '\n' + phoneApplicableCss(productCss)
    expect(at390).toMatch(/\.ln-chat-root[^{}]*\{(?=[^}]*\bwidth:\s*44px)(?=[^}]*\bheight:\s*44px)/)
    expect(at390).toMatch(/\.ln-chat-root\s+span[^{}]*\{[^}]*display:\s*none/)
    // 任务进度：任务卡按内容长高，标题和时间可换行，不再被 60px 固定高裁掉。
    expect(phone).toMatch(/\.ln-task-card\{height:auto;min-height:56px\}/)
    expect(phone).toMatch(/\.ln-task-firstline\{flex-wrap:wrap;row-gap:2px\}/)
    // 引导随抽屉断点折叠，按真实高度占位；抽屉打开时不保留空行。
    const guide = mediaBlocks(read('apps/desktop/src/renderer/src/loom-native/first-run.css'), '@media(max-width:800px)')
    expect(guide).toContain('.ln-frame:has(>.ln-setup-checklist){flex-direction:column}')
    const landscape = mediaBlocks(guide, '@media(min-width:480px) and (max-height:500px)')
    expect(landscape).toContain('.ln-frame:has(>.ln-setup-checklist){flex-direction:row}')
    expect(guide).toContain('.ln-frame:has(>.ln-sidebar,>.ln-inspector)>.ln-setup-checklist{display:none}')
    expect(guide).toContain('.ln-setup-checklist[data-compact]{position:static;transform:none;flex:none;margin:8px 12px 4px;width:auto')
    expect(guide).toContain('max-height:clamp(58px,35%,360px);overflow:auto')
    // 输入区底边至少留 8px；Home 条更高时取安全区。
    expect(at390).toMatch(/\.ln-app:has\(\.ln-composer-area\)\s*\{[^}]*padding-bottom:\s*0/)
    expect(at390).toMatch(/\.ln-composer-area\s*\{[^}]*padding(?:-bottom)?:[^}]*max\(\s*8px\s*,\s*env\(safe-area-inset-bottom/)
    expect(phone).toMatch(/\.ln-send-error\{position:absolute/)
    expect(phone).toMatch(/\.ln-send-error\{[^}]*bottom:calc\(100% - 4px\)/)
    const appSource = read('apps/desktop/src/renderer/src/loom-native/LoomApp.tsx')
    expect(appSource).toContain("window.matchMedia('(max-width: 800px)')")
    // Close ordinary panels on narrow screens, not a live reader or an unsaved editor.
    expect(appSource).toContain('const readerDocked = artifactRoute?.docked === true')
    expect(appSource).toContain('if (compact && !capabilityDirty && !readerDocked) setInspectorOpen(false)')
    expect(appSource).toContain('const sidebarOpen = compact ? mobileList : desktopSidebar')
    expect(appSource).toContain('data-testid="workspace-menu-toggle"')
    expect(mediaAppliesAt390('(max-width:520px)')).toBe(true)
    expect(phoneApplicableCss(nativeCss)).toMatch(/\.ln-composer\{padding:4px 6px;min-height:54px;border-radius:27px/)
    expect(nativeCss).toMatch(/\.ln-composer-footer>textarea,[^{]+\{[^}]*min-width:0[^}]*font-size:16px/)
    // 顶栏在 320/390 只占一条与聊天头合并的 44px 白底栏：工作区菜单、前进后退、搜索、工作、快问、头像全部可达且≥ 44px，不再出现第二条 56px 高栏。
    expect(nativeCss).toMatch(/\.ln-chat-header\{position:relative;display:flex;align-items:center;justify-content:center;gap:6px;height:50px;flex:0 0 50px;padding:0 48px/)
    expect(phone).toMatch(/\.ln-topbar\{height:44px;flex-basis:44px;grid-template-columns:auto minmax\(0,1fr\) auto;padding-inline:4px;gap:0;overflow-x:auto;scrollbar-width:none\}/)
    // 顶栏铺白与聊天面合并，侧栏仍是柔灰 #f7f7f8。
    expect(productCss).toMatch(/\.ln-topbar\{background:var\(--ln-bg\)\}/)
    expect(phone).toMatch(/\.ln-topbar \.ln-icon-button,\.ln-top-work,\.ln-search-trigger,\.ln-user-button,\.ln-topbar \.ln-update-badge\{min-width:44px;min-height:44px\}/)
    expect(phone).toMatch(/\.ln-topbar \.ln-icon-button\{width:44px;height:44px\}/)
    expect(phone).toMatch(/\.ln-top-work\{width:44px;height:44px;padding:0;background:transparent\}/)
    expect(phone).toMatch(/\.ln-user-button\{width:44px;height:44px\}/)
    expect(phone).toMatch(/\.ln-search-trigger\{justify-self:center;width:44px;height:44px;padding:0;border:0;background:transparent\}/)
    expect(phone).toMatch(/\.ln-chat-header\{height:44px;flex-basis:44px\}/)
    // 快速问题触发按钮和菜单开关都靠 .ln-icon-button 规则拿到 44px；不隐藏任何顶栏功能。
    expect(phone).not.toMatch(/\.ln-topbar\{[^}]*display:\s*none/)
    expect(phone).toMatch(/\.ln-portal \.ln-rail \.ln-profile-menu-item\{min-height:44px\}/)
    // 批准：授权卡自己滚动，聊天记录不会被一张长卡挤成 0 高；选项色必须压过基础按钮底色，不能白字落白底。
    expect(phone).toMatch(/\.ln-approval-request\{max-height:min\(46dvh,340px\);overflow:auto\}/)
    expect(nativeCss).toMatch(/\.ln-approval-request>div\{display:flex;gap:8px;flex-wrap:wrap/)
    expect(productCss).toMatch(/\.ln-approval-request button\.is-once\{background:var\(--ln-blue\)!important;color:#fff\}/)
    expect(productCss).toMatch(/\.ln-approval-request button\.is-persistent\{background:var\(--ln-soft-fill\)!important;color:var\(--ln-text\)\}/)
    // 看附件：附件卡占满消息列，长文件名省略而不是撑出横向滚动。
    expect(phone).toMatch(/\.ln-message-files\{width:100%;max-width:100%\}/)
    expect(phone).toMatch(/\.ln-file-card,\.ln-attachment-thumb\{max-width:100%\}/)
    expect(nativeCss).toMatch(/\.ln-attachment-thumb-copy|\.ln-pending-attachment-copy strong\{[^}]*text-overflow:ellipsis/)
  })

  it('thins the glass layer on phones instead of keeping desktop backdrop cost', () => {
    const at390 = phoneApplicableCss(nativeCss) + '\n' + phoneApplicableCss(productCss)
    expect(at390).not.toMatch(/\.ln-(?:sidebar|inspector)\s*(?:,[^{]*)?\{[^}]*backdrop-filter:\s*blur\(/)
    const controls = phoneApplicableCss(read('apps/desktop/src/renderer/src/loom-native/controls.css'))
    expect(controls).toMatch(/\.ln-surface-dialog\s*\{[^}]*background:\s*var\(--ln-bg\);[^}]*backdrop-filter:\s*none;/)
    expect(phone).toMatch(/\.ln-composer\{backdrop-filter:blur\(12px\);/)
  })

  it('collapses the settings navigation to one bar at 760px and expands it on demand', () => {
    // 竖列表的 38vh 封顶已去掉：收起态只占一行，正文拿到整屏。
    expect(settingsPhone).not.toContain('max-height:38vh')
    // 收起态：一行当前分区 + 44px 切换按钮。
    expect(settingsPhone).toMatch(/\.ln-settings-current\{[^}]*display:flex/)
    expect(settingsPhone).toMatch(/\.ln-settings-current\{[^}]*min-height:44px/)
    expect(settingsPhone).toMatch(/\.ln-settings-toggle\{[^}]*min-width:44px/)
    expect(settingsPhone).toMatch(/\.ln-settings-toggle\{[^}]*min-height:44px/)
    // Bottom sheet: single vertical scrollport, not a horizontal strip hiding sections.
    expect(settingsPhone).toMatch(/\.ln-settings-panel\{[^}]*position:absolute;[^}]*inset:auto 0 0;[^}]*overflow:auto/)
    expect(settingsPhone).toMatch(/\.ln-settings-panel\{[^}]*max-height:82%;[^}]*overscroll-behavior:contain/)
    expect(settingsCss).toMatch(/\.ln-settings-nav\{[^}]*flex-direction:column;[^}]*min-width:0/)
    expect(settingsPhone).not.toMatch(/\.ln-settings-nav\{[^}]*flex-direction:row/)
    expect(settingsPhone).toMatch(/\.ln-settings-scrim\{[^}]*inset:0/)
    expect(settingsPhone).toMatch(/\.ln-settings-search input\{[^}]*font-size:16px;[^}]*min-height:44px/)
    expect(settingsPhone).toMatch(/\.ln-settings-item\{[^}]*min-height:44px/)
    expect(settingsPhone).toMatch(/\.ln-settings-search\{[^}]*min-height:44px/)
    expect(settingsPhone).toMatch(/\.ln-settings-current \.ln-settings-title\{[^}]*position:static/)
    // 收起后面板整块 display:none：不在 Tab 顺序里，也不进无障碍树。
    expect(settingsPhone).toMatch(/\.ln-settings-panel\[data-open="false"\]\{display:none\}/)
    // 同一个面板在桌面上仍要显示，所以 `hidden` 只在手机上生效；base 里的 [hidden] 规则负责让它压过 display。
    expect(settingsCss).toMatch(/\.ln-settings-panel\[hidden\]\{display:none\}/)
    // 没有任何超过触达尺寸的固定 min-width 能把 390px 视图撑出横向滚动。
    const fixedWidths = [...settingsPhone.matchAll(/min-width:(\d+)px/g)].map(match => Number(match[1]))
    expect(fixedWidths.every(width => width <= 44)).toBe(true)
    // 桌面两栏保持现状：收起栏不出现，分区列为 232px 的第一栏。
    expect(settingsCss).toMatch(/\.ln-settings-current\{display:none\}/)
    expect(settingsCss).toMatch(/\.ln-settings-list\{[^}]*flex:0 0 232px/)
    expect(settingsCss).toMatch(/\.ln-settings-body\{[^}]*overflow:auto/)
  })

  it('keeps a long device label separate from its accessible revoke action', () => {
    const device: PairedDeviceView = { deviceId: 'a'.repeat(64), label: '手机设备'.repeat(20),
      cloudUserId: 'test', pairedAt: 1, lastUsedAt: 2, revokedAt: null }
    const render = (row: PairedDeviceView) => renderToStaticMarkup(createElement(PairedDeviceRow, {
      device: row, busy: false, onRevoke: () => {}
    }))
    const active = render(device)
    expect(active).toContain(device.label)
    expect(active).toMatch(/class="ln-settings-row-control"[^>]*>\s*<button[^>]*aria-label="撤销 [^"]+ 的登录"/)
    expect(active).not.toMatch(/<button[^>]* disabled/)
    const revoked = render({ ...device, revokedAt: 3 })
    expect(revoked).toContain('data-device-state="revoked"')
    expect(revoked).toMatch(/<button[^>]* disabled/)

    const deviceCss = read('apps/desktop/src/renderer/src/loom-native/plan-a-devices.css')
    expect(deviceCss).toMatch(/\.ln-paired-device-copy\s*\{[^}]*min-width:\s*0[^}]*overflow-wrap:\s*anywhere/)
    expect(primitivesCss).toMatch(/\.ln-settings-row\s*\{[^}]*flex-wrap:\s*wrap/)
    expect(primitivesCss).toMatch(/\.ln-settings-row-control\s*\{[^}]*max-width:\s*100%/)
    expect(mediaBlocks(primitivesCss, '@media(max-width:760px)')).toMatch(
      /\.ln-settings-row-control\s+:where\(button:not\(\.ln-toggle\),\s*select\)\s*\{(?=[^}]*min-height:\s*44px)(?=[^}]*min-width:\s*44px)/)
  })

  it('never reintroduces the retired shell selectors into the native sheets', () => {
    // `.web-login-overlay` 的 auth token（`--conversation-action`）是登录面自己的，不算旧 shell。
    for (const legacy of ['.camp-', '.unified-sidebar', 'app-shell', '.mobile-camp', '.mobile-bottom-navigation']) {
      expect(nativeCss).not.toContain(legacy)
      expect(productCss).not.toContain(legacy)
    }
  })
})

describe('the phone CSS lands on real ConversationView hooks', () => {
  const member = { agentId: 'a1', displayName: 'Nova', avatarRef: null, teamRole: '助手', profilePresence: 'present', membershipStatus: 'active' }
  const approval = {
    id: 'ap1', actionId: 'ac1', actionKind: 'shell.command', actionSummary: '运行 npm test', canonicalInput: {},
    reason: '这条命令会写入工作目录', agentRunId: 'r1', agentId: 'a1', adapterKind: 'pi',
    nativeMethod: null, requestDigest: null, permissionSemantics: 'core_enforced_v1',
    options: [
      { optionId: 'o1', kind: 'allow_once', label: '允许一次', consequence: '只运行这一条命令', nativeResponseDigest: 'd1' },
      { optionId: 'o2', kind: 'allow_session', label: '本次会话允许', consequence: '本会话不再询问', nativeResponseDigest: 'd2' }
    ],
    status: 'pending', requestedForUserId: 'local_user', resolvedByType: null, resolvedById: null,
    resolutionCode: null, version: 1, requestedAt: '2026-11-22T00:00:00.000Z', resolvedAt: null
  } as ActionApprovalView
  const attachment = {
    id: 'at1', displayName: 'release-notes-2026-11-22.png', kind: 'file', fileCount: null,
    mediaType: 'image/png', byteSize: 327_680, previewKind: 'image', availability: 'available'
  } as ThreadMessageAttachmentView
  const thread = {
    schemaVersion: 9, throughGlobalSequence: 1,
    thread: { id: 'th-1', title: '发版群', defaultLeadAgentId: 'a1', projectPath: '/repo/app', projectBindingKind: 'directory', version: 1 },
    members: [member], membershipReconciliations: [], tasksEnabled: true, tasks: [], memberCreations: [],
    messages: [{
      id: 'm1', sequence: 1, authorType: 'user', authorId: 'local_user', authorDisplayName: null,
      body: '截图在这里', withdrawn: false, attachments: [attachment], agentRunId: null, createdAt: '2026-11-22T00:00:00.000Z'
    }],
    messageDeliveries: [], turns: [], agentRuns: [], executionEvidence: [], agentRunFileChanges: [], agentRunImages: [],
    approvals: [approval], contextManifests: [], actions: [], timeline: []
  } as unknown as ThreadSnapshot
  const row: ConversationItem = {
    id: 'th-1', title: '发版群', subtitle: '', agentId: 'a1', threadId: 'th-1', missionId: null, unread: false, updatedAt: null
  }
  const html = renderToStaticMarkup(createElement(ConversationView, {
    item: row, snapshot: thread, agents: [{ agentId: 'a1', displayName: 'Nova', avatarRef: null, teamRole: '助手' } as unknown as AgentProfile],
    bundles: [], loading: false, sending: false, draft: '', files: [], error: null,
    onDraft: () => {}, onFiles: () => {}, onSend: () => {}, onProfile: () => {}, onArtifact: () => {},
    onShowSidebar: () => {}, sidebarHidden: false, onShowWork: () => {}, inspectorHidden: false,
    onAttachment: () => {}, onResolveApproval: () => {}, approvalBusy: false, onMembers: () => {}, onWorkspaceManager: () => {}
  }))

  it('renders the pending approval above the composer with both option buttons', () => {
    expect(html).toContain('class="ln-approval-request"')
    expect(html).toContain('运行 npm test')
    expect(html).toContain('允许一次')
    expect(html).toContain('本次会话允许')
    expect(html).toContain('ln-approval-scope')
    expect(html.indexOf('ln-approval-request')).toBeLessThan(html.indexOf('class="ln-composer"'))
  })

  it('renders a sent attachment as the file card the phone CSS sizes', () => {
    expect(html).toContain('class="ln-message-files"')
    expect(html).toContain('class="ln-file-card is-image"')
    expect(html).toContain('class="ln-attachment-thumb is-image"')
    expect(html).toContain('release-notes-2026-11-22.png')
  })

  it('keeps the composer the only send surface', () => {
    expect(html).toContain('class="ln-composer-area"')
    expect(html).toContain('class="ln-send-button"')
    expect(html.match(/class="ln-send-button"/g)).toHaveLength(1)
    expect(html).not.toContain('ln-recipient-control')
  })
})
