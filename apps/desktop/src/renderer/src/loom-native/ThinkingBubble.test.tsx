// @vitest-environment happy-dom
/**
 * 思考块生命周期：运行中展开 + 「思考中…」脉冲，收尾自动折叠成「已思考 n 秒」，按钮可再展开。
 *
 * 静态形状用 `renderToStaticMarkup` 钉（历史数据 = 没有任何新字段时折叠、时长未知）；
 * 展开/折叠与计时必须真实挂载才看得见，因此这里用 `createRoot` + `act` 在 happy-dom 里跑同一份
 * 组件（与 AgentChart.test.tsx 同一做法），并用只伪造 `Date` 的假时钟结算时长。
 */
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ThinkingBubble, ThinkingBubbles, thinkingBubbleOpen } from './ThinkingBubble'
import type { ChatThinkingEntry } from './thinking-projection'

// React 19 的 `act` 需要这个全局声明（与 AgentChart.test.tsx 同一做法）。
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => { vi.useRealTimers() })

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
    unmount: () => { act(() => root.unmount()); host.remove() }
  }
}

describe('thinkingBubbleOpen: 默认折叠，按需查看', () => {
  it('没点过就按阶段默认：运行中收起、收尾折叠', () => {
    expect(thinkingBubbleOpen(null, true)).toBe(false)
    expect(thinkingBubbleOpen(null, false)).toBe(false)
  })

  it('用户点过就以用户为准（收尾后再点开不会被默认值顶回去）', () => {
    expect(thinkingBubbleOpen(false, true)).toBe(false)
    expect(thinkingBubbleOpen(true, false)).toBe(true)
  })
})

describe('history shape: 没有新字段时默认折叠、时长未知', () => {
  it('只有正文：按钮 aria-expanded=false、摘要只写「已思考」、正文以 hidden 收在折叠体内', () => {
    const html = renderToStaticMarkup(createElement(ThinkingBubble, { text: '只有正文' }))
    expect(html).toContain('data-slot="thinking-bubble"')
    expect(html).toContain('data-state="done"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('<span class="ln-thinking-chevron" aria-hidden="true">')
    expect(html).toMatch(/aria-controls="[^"]+"/)
    expect(html).toContain('<span class="ln-thinking-title">已思考</span>')
    expect(html).toMatch(/<div class="ln-thinking-body"[^>]* hidden=""[^>]*><div class="ln-collapse-inner"><pre>只有正文<\/pre>/)
    expect(html).not.toMatch(/ln-thinking-title">已思考 \d+ 秒/)
  })

  it('空正文不画空壳；截断只多一行只读小字且在正文之后', () => {
    expect(renderToStaticMarkup(createElement(ThinkingBubble, { text: '   ' }))).toBe('')
    const view = mount(createElement(ThinkingBubble, { text: '正文', truncated: true, live: true }))
    expect(view.host.querySelector('pre')?.textContent).toBe('正文')
    expect(view.host.querySelector('.ln-thinking-truncated')?.textContent).toBe('内容已按上限截断')
    expect(view.host.querySelector('button')?.getAttribute('aria-expanded')).toBe('false')
    expect(view.host.textContent).not.toContain('查看完整内容')
    view.unmount()
  })

  it('正文按纯文本转义：标签不会变成元素', () => {
    const html = renderToStaticMarkup(createElement(ThinkingBubble, { text: '<b>*不是加粗*</b>', live: true }))
    expect(html).toMatch(/<pre[^>]*>&lt;b&gt;\*不是加粗\*&lt;\/b&gt;<\/pre>/)
  })
})

describe('live lifecycle: 运行中按需展开，收尾自动折叠成「已思考 n 秒」', () => {
  it('运行中显示「思考中…」，可展开正文；收尾后自动折叠并结算时长', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-27T10:00:01.000Z'))
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    const button = view.host.querySelector<HTMLButtonElement>('button.ln-thinking-toggle')
    expect(button).not.toBeNull()
    expect(button?.getAttribute('aria-expanded')).toBe('false')
    act(() => button?.click())
    expect(button?.getAttribute('aria-expanded')).toBe('true')
    expect(button?.textContent).toContain('思考中…')
    expect(view.host.querySelector('.ln-thinking-pulse')).not.toBeNull()
    expect(view.host.querySelector('pre')?.textContent).toBe('第一段思考')
    expect(view.host.querySelector('[data-slot="thinking-bubble"]')?.getAttribute('data-state')).toBe('thinking')

    // 同一个块正文变长：仍展开、正文跟着更新。
    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '第一段思考，又写长了一点' })], live: true }))
    expect(view.host.querySelector('pre')?.textContent).toBe('第一段思考，又写长了一点')
    expect(button?.getAttribute('aria-expanded')).toBe('true')

    // 收尾：自动折叠一次，摘要换成「已思考 n 秒」（起点取证据时间戳，3.4s 向上取整 = 4s）。
    vi.setSystemTime(new Date('2026-11-27T10:00:04.400Z'))
    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '第一段思考，又写长了一点' })], live: false }))
    expect(view.host.querySelector('[data-slot="thinking-bubble"]')?.getAttribute('data-state')).toBe('done')
    expect(button?.getAttribute('aria-expanded')).toBe('false')
    expect(button?.textContent).toContain('已思考 4 秒')
    expect(view.host.querySelector('.ln-thinking-pulse')).toBeNull()
    expect(view.host.querySelector('.ln-thinking-body')?.hasAttribute('hidden')).toBe(true)
    view.unmount()
  })

  it('收尾后点按钮展开正文；后续重渲染/刷新不会把它再收回去', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-27T10:00:01.000Z'))
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    vi.setSystemTime(new Date('2026-11-27T10:00:03.000Z'))
    view.render(createElement(ThinkingBubbles, { entries: [entry()], live: false }))
    const button = view.host.querySelector<HTMLButtonElement>('button.ln-thinking-toggle')!
    expect(button.getAttribute('aria-expanded')).toBe('false')

    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(view.host.querySelector('.ln-thinking-body')?.hasAttribute('hidden')).toBe(false)
    expect(view.host.querySelector('pre')?.textContent).toBe('第一段思考')

    // 同一个收尾阶段再渲染（父组件刷新）不能把用户刚点开的那一块又收回去。
    view.render(createElement(ThinkingBubbles, { entries: [entry()], live: false }))
    expect(button.getAttribute('aria-expanded')).toBe('true')
    view.unmount()
  })

  it('运行中手动收起后，同阶段正文变长仍保持收起；下一次运行阶段仍默认收起', () => {
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    const button = view.host.querySelector<HTMLButtonElement>('button.ln-thinking-toggle')!
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('false')

    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '第一段思考，还在继续写' })], live: true }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('思考中…')

    view.render(createElement(ThinkingBubbles, { entries: [entry()], live: false }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('已思考')

    // 新阶段不主动推开正文；显式打开后仍是新内容。
    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '下一个 run 的思考' })], live: true }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(view.host.querySelector('pre')?.textContent).toBe('下一个 run 的思考')
    view.unmount()
  })

  it('a6_f27_0 运行中手动收起后，同阶段正文变长仍保持收起；下一次运行阶段仍默认收起', () => {
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    const button = view.host.querySelector<HTMLButtonElement>('button.ln-thinking-toggle')!
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('false')

    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '短' })], live: true }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('思考中…')

    view.render(createElement(ThinkingBubbles, { entries: [entry()], live: false }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('已思考')

    // 新阶段不主动推开正文；显式打开后仍是新内容。
    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '下一个 run 的思考' })], live: true }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(view.host.querySelector('pre')?.textContent).toBe('下一个 run 的思考')
    view.unmount()
  })

  it('a6_f27_2 运行中手动收起后，同阶段正文变长仍保持收起；下一次运行阶段仍默认收起', () => {
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    const button = view.host.querySelector<HTMLButtonElement>('button.ln-thinking-toggle')!
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('false')

    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' })], live: true }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('思考中…')

    view.render(createElement(ThinkingBubbles, { entries: [entry()], live: false }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('已思考')

    // 新阶段不主动推开正文；显式打开后仍是新内容。
    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '下一个 run 的思考' })], live: true }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(view.host.querySelector('pre')?.textContent).toBe('下一个 run 的思考')
    view.unmount()
  })

  it('a6_f27_3 运行中手动收起后，同阶段正文变长仍保持收起；下一次运行阶段仍默认收起', () => {
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    const button = view.host.querySelector<HTMLButtonElement>('button.ln-thinking-toggle')!
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('false')

    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '第一段\n第二段' })], live: true }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('思考中…')

    view.render(createElement(ThinkingBubbles, { entries: [entry()], live: false }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('已思考')

    // 新阶段不主动推开正文；显式打开后仍是新内容。
    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '下一个 run 的思考' })], live: true }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(view.host.querySelector('pre')?.textContent).toBe('下一个 run 的思考')
    view.unmount()
  })

  it('a6_f27_1 运行中手动收起后，同阶段正文变长仍保持收起；下一次运行阶段仍默认收起', () => {
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: true }))
    const button = view.host.querySelector<HTMLButtonElement>('button.ln-thinking-toggle')!
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('false')

    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界' })], live: true }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('思考中…')

    view.render(createElement(ThinkingBubbles, { entries: [entry()], live: false }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('已思考')

    // 新阶段不主动推开正文；显式打开后仍是新内容。
    view.render(createElement(ThinkingBubbles, { entries: [entry({ text: '下一个 run 的思考' })], live: true }))
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(view.host.querySelector('pre')?.textContent).toBe('下一个 run 的思考')
    view.unmount()
  })

  it('没有证据时间戳就从第一次运行中渲染开始计时', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-27T10:00:00.000Z'))
    const view = mount(createElement(ThinkingBubbles, { entries: [entry({ occurredAt: '' })], live: true }))
    vi.setSystemTime(new Date('2026-11-27T10:00:02.200Z'))
    view.render(createElement(ThinkingBubbles, { entries: [entry({ occurredAt: '' })], live: false }))
    expect(view.host.querySelector('button')?.textContent).toContain('已思考 3 秒')
    view.unmount()
  })

  it('历史快照一挂载就已收尾：没有可信起点，不编造秒数', () => {
    const view = mount(createElement(ThinkingBubbles, { entries: [entry()], live: false }))
    const button = view.host.querySelector('button.ln-thinking-toggle')
    expect(button?.getAttribute('aria-expanded')).toBe('false')
    expect(button?.textContent).toBe('已思考')
    view.unmount()
  })
})
