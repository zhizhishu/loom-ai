// @vitest-environment happy-dom
/**
 * 思考块生命周期：运行中自动展开 + 状态脉冲，收尾后自动折叠成可点的「段数 + 运行耗时」摘要。
 *
 * 静态形状用 `renderToStaticMarkup` 钉（历史数据 = 没有任何新字段时与以前一样）；
 * 展开/折叠的切换必须真实挂载才看得见（原生 `<details>` 的 `open` 由 React 控制），
 * 因此这里用 `createRoot` + `act` 在 happy-dom 里跑同一份组件（与 AgentChart.test.tsx 同一做法）。
 */
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ThinkingBubble, ThinkingBubbles, thinkingBubbleOpen, thinkingCharCount } from './ThinkingBubble'
import type { ChatThinkingEntry } from './thinking-projection'

// React 19 的 `act` 需要这个全局声明（与 AgentChart.test.tsx 同一做法）。
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const entry = (over: Partial<ChatThinkingEntry> = {}): ChatThinkingEntry => ({
  key: 'run-1\u00001\u0000item-1', agentRunId: 'run-1', executionEpoch: 1, itemId: 'item-1',
  sequence: 1, text: '第一段思考', truncated: false, occurredAt: '2026-11-27T10:00:01.000Z', ...over
})

function mount(element: ReactElement): { host: HTMLElement; render(next: ReactElement): void; unmount(): void } {
  const host = document.createElement('div')
  document.body.append(host)
  const root: Root = createRoot(host)
  act(() => { root.render(element) })
  return {
    host,
    render: next => act(() => { root.render(next) }),
    unmount: () => act(() => root.unmount())
  }
}

describe('thinkingBubbleOpen: 自动展开的唯一口径', () => {
  it('没点过就按阶段默认：运行中展开、收尾折叠', () => {
    expect(thinkingBubbleOpen(null, true)).toBe(true)
    expect(thinkingBubbleOpen(null, false)).toBe(false)
  })

  it('用户点过就以用户为准（收尾后再点开不会被默认值顶回去）', () => {
    expect(thinkingBubbleOpen(false, true)).toBe(false)
    expect(thinkingBubbleOpen(true, false)).toBe(true)
  })
})

describe('thinkingCharCount: 字数按码位数', () => {
  it('中文、标点、换行按字算', () => {
    expect(thinkingCharCount('第一段思考')).toBe(5)
    expect(thinkingCharCount('第一段思考，又写长了一点')).toBe(12)
    expect(thinkingCharCount('一\n二')).toBe(3)
  })

  it('代理对（emoji / 扩展区汉字）算一个字，不是两个 UTF-16 单元', () => {
    expect(thinkingCharCount('😀a')).toBe(2)
    expect(thinkingCharCount('𠮷野家')).toBe(3)
  })
})

describe('history shape: 没有新字段时与以前完全一致', () => {
  it('只有正文：折叠、summary 只有「思考过程 + 字数」、不出脉冲、不提耗时', () => {
    expect(renderToStaticMarkup(createElement(ThinkingBubble, { text: '只有正文' }))).toBe(
      '<details class="ln-thinking-bubble" data-slot="thinking-bubble" data-state="done">'
      + '<summary><span class="ln-thinking-title">思考过程</span><span class="ln-thinking-chars">· 4 字</span></summary>'
      + '<pre>只有正文</pre></details>'
    )
  })

  it('空正文不画空壳；截断只多一行只读小字且在正文之后', () => {
    expect(renderToStaticMarkup(createElement(ThinkingBubble, { text: '   ' }))).toBe('')
    const html = renderToStaticMarkup(createElement(ThinkingBubble, { text: '正文', truncated: true }))
    expect(html).toContain('<pre>正文</pre><p class="ln-thinking-truncated">内容已按上限截断</p>')
    expect(html).not.toContain('<button')
    expect(html).not.toContain('查看完整内容')
  })

  it('正文按纯文本转义：标签不会变成元素', () => {
    const html = renderToStaticMarkup(createElement(ThinkingBubble, { text: '<b>*不是加粗*</b>' }))
    expect(html).toContain('<pre>&lt;b&gt;*不是加粗*&lt;/b&gt;</pre>')
  })
})

describe('live lifecycle: 运行中展开 + 脉冲，收尾折叠 + 段数/运行耗时', () => {
  it('运行中自动展开并显示状态脉冲，收尾自动折叠', () => {
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    const live = view.host.querySelector('details.ln-thinking-bubble')
    expect(live).not.toBeNull()
    expect(live?.hasAttribute('open')).toBe(true)
    expect(live?.getAttribute('data-state')).toBe('thinking')
    expect(view.host.querySelector('.ln-thinking-pulse')).not.toBeNull()
    expect(live?.querySelector('.ln-thinking-count')?.textContent).toBe('· 第 1/1 段')
    expect(live?.querySelector('.ln-thinking-chars')?.textContent).toBe('· 5 字')
    expect(live?.querySelector('.ln-thinking-elapsed')).toBeNull()

    view.render(createElement(ThinkingBubbles, { entries: [entry()], live: false, runDuration: '1 分 0 秒' }))
    const done = view.host.querySelector('details.ln-thinking-bubble')
    expect(done?.hasAttribute('open')).toBe(false)
    expect(done?.getAttribute('data-state')).toBe('done')
    expect(view.host.querySelector('.ln-thinking-pulse')).toBeNull()
    expect(done?.querySelector('.ln-thinking-elapsed')?.textContent).toBe('· 运行耗时 1 分 0 秒')
    view.unmount()
  })

  it('同一稳定 key 的正文变长只更新那一块，运行中保持展开', () => {
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '第一段思考，又写长了一点' })], live: true }))
    const bubbles = view.host.querySelectorAll('details.ln-thinking-bubble')
    expect(bubbles).toHaveLength(1)
    expect(bubbles[0].querySelector('pre')?.textContent).toBe('第一段思考，又写长了一点')
    // 字数跟着正文长：同一个稳定 key，不新增块。
    expect(bubbles[0].querySelector('.ln-thinking-chars')?.textContent).toBe('· 12 字')
    expect(bubbles[0].hasAttribute('open')).toBe(true)
    view.unmount()
  })

  it('每个块都带自己的段数（第 i/N 段），key 用投影给的稳定 key', () => {
    const view = mount(createElement(ThinkingBubbles, {
      entries: [entry(), entry({ key: 'run-1\u00001\u0000item-2', itemId: 'item-2', sequence: 2, text: '第二段思考' })],
      live: false,
      runDuration: '2 秒'
    }))
    const counts = [...view.host.querySelectorAll('.ln-thinking-count')].map(node => node.textContent)
    expect(counts).toEqual(['· 第 1/2 段', '· 第 2/2 段'])
    const chars = [...view.host.querySelectorAll('.ln-thinking-chars')].map(node => node.textContent)
    expect(chars).toEqual(['· 5 字', '· 5 字'])
    expect(view.host.querySelectorAll('.ln-thinking-elapsed')).toHaveLength(2)
    view.unmount()
  })
})

/**
 * 真的改 DOM 的 `open` 再发 toggle：组件是受控的，用户操作只能通过这个事件进来。
 * `bubbles: true` 保证 React 无论把 onToggle 挂在元素上还是根上都收得到。
 */
const toggle = (details: Element, open: boolean): void => {
  ;(details as HTMLDetailsElement).open = open
  details.dispatchEvent(new Event('toggle', { bubbles: true }))
}

describe('user disclosure lifecycle: 手动展开/收起与阶段切换', () => {
  it('运行中默认展开；手动收起后，同阶段正文变长仍保持收起（用户选择不被阶段默认顶回去）', () => {
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    const first = view.host.querySelector('details.ln-thinking-bubble')
    expect(first?.hasAttribute('open')).toBe(true)
    act(() => { toggle(first!, false) })
    expect(view.host.querySelector('details.ln-thinking-bubble')?.hasAttribute('open')).toBe(false)

    // 同一个 live 阶段里的正文增长：新正文进来了，但用户要收着看就还是收着。
    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '第一段思考，还在继续写' })], live: true }))
    const updated = view.host.querySelector('details.ln-thinking-bubble')
    expect(updated?.hasAttribute('open')).toBe(false)
    expect(updated?.querySelector('pre')?.textContent).toBe('第一段思考，还在继续写')
    view.unmount()
  })

  it('程序改 open 属性引发的 toggle 回响不会改掉用户的选择', () => {
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    const details = view.host.querySelector('details.ln-thinking-bubble')!
    act(() => { toggle(details, false) })
    expect(view.host.querySelector('details.ln-thinking-bubble')?.hasAttribute('open')).toBe(false)
    // 回响：DOM 与刚渲染的 open 值一致（都 false），不该被当成一次用户操作。
    act(() => { details.dispatchEvent(new Event('toggle', { bubbles: true })) })
    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '回响之后的更长正文' })], live: true }))
    expect(view.host.querySelector('details.ln-thinking-bubble')?.hasAttribute('open')).toBe(false)
    view.unmount()
  })

  it('收尾自动折叠；用户点开历史后跨重渲染保持展开', () => {
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    view.render(createElement(ThinkingBubbles, { entries: [entry()], live: false, runDuration: '1 分 0 秒' }))
    const done = view.host.querySelector('details.ln-thinking-bubble')
    expect(done?.hasAttribute('open')).toBe(false)
    act(() => { toggle(done!, true) })
    expect(view.host.querySelector('details.ln-thinking-bubble')?.hasAttribute('open')).toBe(true)

    // 同一个收尾阶段再渲染（父组件刷新）不能把用户刚点开的那一块又收回去。
    view.render(createElement(ThinkingBubbles, { entries: [entry()], live: false, runDuration: '1 分 0 秒' }))
    expect(view.host.querySelector('details.ln-thinking-bubble')?.hasAttribute('open')).toBe(true)
    view.unmount()
  })

  it('新的运行阶段把选择清回阶段默认：重新自动展开', () => {
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    act(() => { toggle(view.host.querySelector('details.ln-thinking-bubble')!, false) })
    expect(view.host.querySelector('details.ln-thinking-bubble')?.hasAttribute('open')).toBe(false)
    view.render(createElement(ThinkingBubbles, { entries: [entry()], live: false }))
    expect(view.host.querySelector('details.ln-thinking-bubble')?.hasAttribute('open')).toBe(false)

    // 下一个 live 阶段是新的默认：自动展开，上一轮的手动收起不跟过来。
    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '下一个 run 的思考' })], live: true }))
    const next = view.host.querySelector('details.ln-thinking-bubble')
    expect(next?.hasAttribute('open')).toBe(true)
    expect(next?.querySelector('pre')?.textContent).toBe('下一个 run 的思考')
    view.unmount()
  })
})
