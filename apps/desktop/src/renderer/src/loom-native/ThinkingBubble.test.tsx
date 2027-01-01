// @vitest-environment happy-dom
/**
 * 思考块生命周期：默认收起 + 「思考中…」脉冲，收尾自动折叠成「已思考 n 秒」，按钮可再展开；
 * 一个 entries 锚点里的多条证据合并成唯一一块，按 sequence 顺序以 `\n\n───\n\n` 拼接。
 *
 * 静态形状用 `renderToStaticMarkup` 钉（历史数据 = 没有任何新字段时折叠、时长未知）；
 * 展开/折叠与计时必须真实挂载才看得见，因此这里用 `createRoot` + `act` 在 happy-dom 里跑同一份
 * 组件（与 AgentChart.test.tsx 同一做法），并用只伪造 `Date` 的假时钟结算时长。
 */
import { act, createElement, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ThreadClientProvider, type ThreadClient } from '../camp-client'
import { ConversationView, type ConversationViewProps } from './ConversationView'
import { ThinkingBubble, ThinkingBubbles, ThinkingShell, thinkingBubbleOpen } from './ThinkingBubble'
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

describe('steer: a reply settles independently of its run', () => {
  const at = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString()
  const reply = { id: 'first', authorType: 'agent', authorId: 'a', body: 'answer one', version: 1,
    sourceAgentRunId: 'run-1', sequence: 1, createdAt: at(1000), withdrawn: false, attachments: [] }
  const followUp = { ...reply, id: 'question', authorId: 'me', authorType: 'user', body: 'follow up',
    sourceAgentRunId: null, sequence: 2, createdAt: at(1051) }
  const second = { ...reply, id: 'second', body: 'answer two', sequence: 3, createdAt: at(3000) }
  const chat = (messages: unknown[], sidecarPreview?: ConversationViewProps['sidecarPreview']) => {
    const snapshot = {
      thread: { id: 'th', title: 'Test', defaultLeadAgentId: 'a' }, messages, members: [], timeline: [], approvals: [],
      agentRuns: [{ id: 'run-1', agentId: 'a', status: 'running', executionEpoch: 1, executionToolCount: 1,
        executionEvidenceCount: 4, startedAt: at(0), createdAt: at(0), endedAt: null, cancelRequestedAt: null }],
      executionEvidence: [900, 1050, 1052].map((ms, index) => ({ agentRunId: 'run-1', executionEpoch: 1,
        eventType: 'agent.thought.block', occurredAt: at(ms), sequence: index + 1, payload: { itemId: String(ms), text: `thought-${ms}` } }))
    } as unknown as ConversationViewProps['snapshot']
    return renderToStaticMarkup(<ThreadClientProvider client={{} as ThreadClient}>
      <ConversationView item={{ id: 'th', threadId: 'th', agentId: 'a', missionId: null, title: 'Test', subtitle: '', unread: false, updatedAt: null }}
        snapshot={snapshot} sidecarPreview={sidecarPreview} agents={[]} bundles={[]} loading={false} sending={false} draft="" files={[]} error={null}
        onDraft={vi.fn()} onFiles={vi.fn()} onSend={vi.fn()} onProfile={vi.fn()} onArtifact={vi.fn()} onShowSidebar={vi.fn()} sidebarHidden={false}
        onShowWork={vi.fn()} inspectorHidden={false} onAttachment={vi.fn()} onResolveApproval={vi.fn()} approvalBusy={false}/>
    </ThreadClientProvider>)
  }

  it('seals nonempty replies and older empty replies; only later evidence moves to the live shell', () => {
    for (const messages of [[reply], [reply, followUp], [{ ...reply, body: '' }, followUp]]) {
      const html = chat(messages)
      const first = html.split('data-message-id="first"')[1].split('</article>')[0]
      expect(first).toContain('data-slot="thinking-bubble" data-state="done"')
      expect(first).toContain('thought-900\n\n───\n\nthought-1050')
      expect(first).not.toContain('thought-1052')
      expect(first).toContain('class="ln-chat-tools-glyph" data-state="completed"')
      const pending = html.split('data-slot="thinking-shell"')[1].split('</article>')[0]
      expect(pending).toContain('data-state="thinking"')
      expect(pending).toContain('thought-1052')
      expect(pending).not.toContain('run-tools-shell')
    }
    const after = chat([reply, followUp, second])
    expect(after).not.toContain('data-slot="thinking-shell"')
    expect(after.split('data-message-id="second"')[1]).toContain('thought-1052')
    expect(after.match(/class="ln-thinking-toggle"/g)).toHaveLength(2)
    expect(after.match(/data-slot="run-tools-shell"/g)).toHaveLength(1)
  })

  it('shows a plain-text sidecar pair only until the matching latest reply lands', () => {
    const preview = { sidecarId: 'sc', agentId: 'a', userText: 'quick question', streamingText: '' }
    expect(chat([reply], preview)).toContain('ln-sidecar-pulse')
    const stream = chat([reply], { ...preview, streamingText: '<partial>' })
    expect(stream.match(/data-sidecar-id="sc"/g)).toHaveLength(2)
    expect(stream).toContain('data-live-state="streaming"')
    expect(stream).toContain('&lt;partial&gt;')
    expect(chat([reply, second], { ...preview, streamingText: second.body })).not.toContain('data-sidecar-id')
  })
})

describe('multiple entries: 一个 entries 锚点至多一块折叠气泡', () => {
  it('多条条目只画一个气泡、一个按钮；按 sequence 升序用分隔行拼接，正文保持纯文本转义', () => {
    // 故意打乱数组顺序：拼接顺序按 sequence，而不是调用方数组顺序。
    const entries = [
      entry({ key: 'k-3', itemId: 'i-3', sequence: 3, text: '第三段 <b>*不是加粗*</b>' }),
      entry({ key: 'k-1', itemId: 'i-1', sequence: 1, text: '第一段' }),
      entry({ key: 'k-2', itemId: 'i-2', sequence: 2, text: '第二段' })
    ]
    const html = renderToStaticMarkup(createElement(ThinkingBubbles, { entries, live: true }))
    expect(html.split('ln-thinking-bubble').length - 1).toBe(1)
    expect(html.split('class="ln-thinking-toggle"').length - 1).toBe(1)
    expect(html).toContain('data-slot="thinking-bubble" data-state="thinking"')
    expect(html).toContain('<pre>第一段\n\n───\n\n第二段\n\n───\n\n第三段 &lt;b&gt;*不是加粗*&lt;/b&gt;</pre>')
    expect(html).not.toContain('<b>')
  })

  it('同一个按钮展开/收起全部合并正文；追加条目保持展开（key 固定取序列首条，不重挂载）', () => {
    const entries = [
      entry({ key: 'k-1', itemId: 'i-1', sequence: 1, text: '第一段' }),
      entry({ key: 'k-2', itemId: 'i-2', sequence: 2, text: '第二段' }),
      entry({ key: 'k-3', itemId: 'i-3', sequence: 3, text: '第三段' })
    ]
    const view = mount(createElement(ThinkingBubbles, { entries, live: true }))
    expect(view.host.querySelectorAll('[data-slot="thinking-bubble"]')).toHaveLength(1)
    expect(view.host.querySelectorAll('button.ln-thinking-toggle')).toHaveLength(1)
    const button = view.host.querySelector<HTMLButtonElement>('button.ln-thinking-toggle')!
    expect(button.getAttribute('aria-expanded')).toBe('false')
    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(view.host.querySelector('.ln-thinking-body')?.hasAttribute('hidden')).toBe(false)
    expect(view.host.querySelector('pre')?.textContent).toBe('第一段\n\n───\n\n第二段\n\n───\n\n第三段')

    // 追加第 4 条：仍只有一块、同一实例，用户点开的展开状态不被重置。
    view.render(createElement(ThinkingBubbles, {
      entries: [...entries, entry({ key: 'k-4', itemId: 'i-4', sequence: 4, text: '第四段' })], live: true
    }))
    expect(view.host.querySelectorAll('[data-slot="thinking-bubble"]')).toHaveLength(1)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(view.host.querySelector('pre')?.textContent).toBe('第一段\n\n───\n\n第二段\n\n───\n\n第三段\n\n───\n\n第四段')

    act(() => button.click())
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(view.host.querySelector('.ln-thinking-body')?.hasAttribute('hidden')).toBe(true)
    view.unmount()
  })

  it('任一条 truncated=true 就只多一行截断小字；全为 false 不出', () => {
    const truncated = renderToStaticMarkup(createElement(ThinkingBubbles, {
      entries: [
        entry({ key: 'k-1', itemId: 'i-1', sequence: 1, text: '甲' }),
        entry({ key: 'k-2', itemId: 'i-2', sequence: 2, text: '乙', truncated: true })
      ]
    }))
    expect(truncated.split('内容已按上限截断').length - 1).toBe(1)
    expect(truncated).toContain('<p class="ln-thinking-truncated">内容已按上限截断</p>')
    const plain = renderToStaticMarkup(createElement(ThinkingBubbles, {
      entries: [
        entry({ key: 'k-1', itemId: 'i-1', sequence: 1, text: '甲' }),
        entry({ key: 'k-2', itemId: 'i-2', sequence: 2, text: '乙' })
      ]
    }))
    expect(plain).not.toContain('ln-thinking-truncated')
  })

  it('live/done：运行中一块脉冲，收尾一块结算；计时起点取最早有效 occurredAt（跳过非法/缺失）', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-27T10:00:01.000Z'))
    const entries = [
      // 首条（也是 sequence 最小）时间较晚；真正最早的有效时间是 sequence 2 的 10:00:01。
      entry({ key: 'k-1', itemId: 'i-1', sequence: 1, text: '前段', occurredAt: '2026-11-27T10:00:05.000Z' }),
      entry({ key: 'k-4', itemId: 'i-4', sequence: 4, text: '坏时间', occurredAt: 'not-a-date' }),
      entry({ key: 'k-2', itemId: 'i-2', sequence: 2, text: '后段', occurredAt: '2026-11-27T10:00:01.000Z' }),
      entry({ key: 'k-3', itemId: 'i-3', sequence: 3, text: '无时间', occurredAt: '' })
    ]
    const view = mount(createElement(ThinkingBubbles, { entries, live: true }))
    expect(view.host.querySelectorAll('.ln-thinking-bubble')).toHaveLength(1)
    expect(view.host.querySelectorAll('button.ln-thinking-toggle')).toHaveLength(1)
    const button = view.host.querySelector<HTMLButtonElement>('button.ln-thinking-toggle')!
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('思考中…')
    expect(view.host.querySelector('.ln-thinking-pulse')).not.toBeNull()
    expect(view.host.querySelector('[data-slot="thinking-bubble"]')?.getAttribute('data-state')).toBe('thinking')
    act(() => button.click())
    expect(view.host.querySelector('pre')?.textContent)
      .toBe('前段\n\n───\n\n后段\n\n───\n\n无时间\n\n───\n\n坏时间')

    // 10:00:04.400 - 10:00:01.000 = 3.4s，向上取整 4s；若错用首条 10:00:05 则会得到 0s。
    vi.setSystemTime(new Date('2026-11-27T10:00:04.400Z'))
    view.render(createElement(ThinkingBubbles, { entries, live: false }))
    expect(view.host.querySelectorAll('.ln-thinking-bubble')).toHaveLength(1)
    expect(view.host.querySelector('[data-slot="thinking-bubble"]')?.getAttribute('data-state')).toBe('done')
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(button.textContent).toContain('已思考 4 秒')
    expect(view.host.querySelector('.ln-thinking-pulse')).toBeNull()
    expect(view.host.querySelector('.ln-thinking-body')?.hasAttribute('hidden')).toBe(true)
    view.unmount()
  })

  it('多条都没有有效 occurredAt 时从第一次运行中渲染开始计时，不拿 0 或非法值伪造起点', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-27T10:00:00.000Z'))
    const entries = [
      entry({ key: 'k-1', itemId: 'i-1', sequence: 1, text: '甲', occurredAt: '' }),
      entry({ key: 'k-2', itemId: 'i-2', sequence: 2, text: '乙', occurredAt: 'not-a-date' })
    ]
    const view = mount(createElement(ThinkingBubbles, { entries, live: true }))
    vi.setSystemTime(new Date('2026-11-27T10:00:02.200Z'))
    view.render(createElement(ThinkingBubbles, { entries, live: false }))
    expect(view.host.querySelector('button')?.textContent).toContain('已思考 3 秒')
    view.unmount()
  })

  it('空/缺失正文不丢段（保留空位与分隔行）；全为空正文仍不出空壳', () => {
    const html = renderToStaticMarkup(createElement(ThinkingBubbles, {
      entries: [
        entry({ key: 'k-1', itemId: 'i-1', sequence: 1, text: '甲' }),
        entry({ key: 'k-2', itemId: 'i-2', sequence: 2, text: '' }),
        entry({ key: 'k-3', itemId: 'i-3', sequence: 3, text: undefined as unknown as string }),
        entry({ key: 'k-4', itemId: 'i-4', sequence: 4, text: '丁' })
      ]
    }))
    expect(html).toContain('<pre>甲\n\n───\n\n\n\n───\n\n\n\n───\n\n丁</pre>')
    expect(renderToStaticMarkup(createElement(ThinkingBubbles, { entries: [entry({ text: '' })] }))).toBe('')
    expect(renderToStaticMarkup(createElement(ThinkingBubbles, {
      entries: [entry({ key: 'k-a', sequence: 1, text: '' }), entry({ key: 'k-b', sequence: 2, text: '   ' })]
    }))).toBe('')
    expect(renderToStaticMarkup(createElement(ThinkingBubbles, { entries: null }))).toBe('')
    expect(renderToStaticMarkup(createElement(ThinkingBubbles, { entries: [] }))).toBe('')
  })

  it('ThinkingShell 兼容多条 entries 与既有 API：壳里仍只有一个气泡，不展示 runDuration', () => {
    const html = renderToStaticMarkup(createElement(ThinkingShell, {
      runId: 'run-1',
      entries: [
        entry({ key: 'k-1', itemId: 'i-1', sequence: 1, text: '甲' }),
        entry({ key: 'k-2', itemId: 'i-2', sequence: 2, text: '乙' })
      ],
      authorName: 'Nova', showAuthor: false, live: true, runDuration: '9 秒'
    }))
    expect(html).toContain('data-slot="thinking-shell" data-thinking-run-id="run-1"')
    expect(html).toContain('class="ln-message-content ln-message-with-thinking"')
    expect(html.split('ln-thinking-bubble').length - 1).toBe(1)
    expect(html).toContain('data-state="thinking"')
    expect(html).toContain('<pre>甲\n\n───\n\n乙</pre>')
    expect(html).not.toContain('9 秒')
    expect(renderToStaticMarkup(createElement(ThinkingShell, { runId: 'run-1', authorName: 'Nova', showAuthor: false }))).toBe('')
  })
})
