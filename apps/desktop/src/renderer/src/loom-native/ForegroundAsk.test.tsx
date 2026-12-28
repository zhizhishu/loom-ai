// @vitest-environment happy-dom
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadClient } from '../camp-client'
import { ForegroundAsk, appendDictationText, foregroundAskParams, readForegroundAskAnswer, useForegroundAsk } from './ForegroundAsk'

const voice = vi.hoisted(() => ({ props: null as null | { onText(value: string): void; reply?: string; disabled?: boolean } }))
vi.mock('./VoiceDraft', () => ({
  VoiceDraft: (props: { onText(value: string): void; reply?: string; disabled?: boolean }) => {
    voice.props = props
    return null
  }
}))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type PendingCall = {
  method: string
  params: unknown
  resolve(value: unknown): void
  reject(reason?: unknown): void
}

function fakeClient() {
  const pending: PendingCall[] = []
  const request = vi.fn((method: string, params?: unknown) => new Promise((resolve, reject) => {
    pending.push({ method, params, resolve, reject })
  }))
  return { client: { request } as unknown as ThreadClient, request, pending }
}

function Harness({ client, threadId, scopeKey = null, timeoutMs = 30_000, draft = '', plainText = false }: {
  client: ThreadClient | null
  threadId: string | null
  scopeKey?: string | null
  timeoutMs?: number
  draft?: string
  plainText?: boolean
}) {
  const controller = useForegroundAsk({ client, threadId, scopeKey, timeoutMs })
  return <ForegroundAsk controller={controller} draft={draft} plainText={plainText}/>
}

interface Mounted {
  host: HTMLElement
  rerender(next: ReactElement): Promise<void>
  unmount(): Promise<void>
}

async function render(element: ReactElement): Promise<Mounted> {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(element) })
  return {
    host,
    rerender: async next => { await act(async () => { root.render(next) }) },
    unmount: async () => { await act(async () => { root.unmount() }); host.remove() }
  }
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function press(target: HTMLElement, key: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  await act(async () => { target.dispatchEvent(event) })
  return event
}

async function click(target: HTMLElement): Promise<void> {
  await act(async () => { target.click() })
}

async function resolve(call: PendingCall, value: unknown): Promise<void> {
  await act(async () => { call.resolve(value); await Promise.resolve(); await Promise.resolve() })
}

async function reject(call: PendingCall, reason: unknown): Promise<void> {
  await act(async () => { call.reject(reason); await Promise.resolve(); await Promise.resolve() })
}

const askInput = (host: HTMLElement): HTMLInputElement =>
  host.querySelector<HTMLInputElement>('[data-testid="foreground-ask-input"]') as HTMLInputElement
const submitButton = (host: HTMLElement): HTMLButtonElement =>
  host.querySelector<HTMLButtonElement>('[data-testid="foreground-ask-submit"]') as HTMLButtonElement
const answerOf = (host: HTMLElement): HTMLElement | null =>
  host.querySelector<HTMLElement>('[data-testid="foreground-ask-answer"]')

beforeEach(() => { voice.props = null })

describe('foreground fastloop protocol', () => {
  it('sends question (never text), effort off and isolate true', () => {
    const params = foregroundAskParams('th-1', '问一下')
    expect(params).toEqual({ threadId: 'th-1', question: '问一下', effort: 'off', isolate: true })
    expect(Object.keys(params).sort()).toEqual(['effort', 'isolate', 'question', 'threadId'])
    expect('text' in params).toBe(false)
  })

  it('accepts only isolated matching-thread text and never reads reasoning', () => {
    expect(readForegroundAskAnswer({ isolated: true, threadId: 'th-1', text: '回答', reasoning: '秘密' }, 'th-1')).toBe('回答')
    expect(readForegroundAskAnswer({ isolated: true, threadId: 'th-2', text: '错线程' }, 'th-1')).toBeNull()
    expect(readForegroundAskAnswer({ isolated: false, threadId: 'th-1', text: '未隔离' }, 'th-1')).toBeNull()
    expect(readForegroundAskAnswer({ threadId: 'th-1', text: '缺隔离' }, 'th-1')).toBeNull()
    expect(readForegroundAskAnswer({ isolated: true, threadId: 'th-1', reasoning: '只有推理' }, 'th-1')).toBeNull()
    expect(readForegroundAskAnswer(null, 'th-1')).toBeNull()
  })
})

describe('ForegroundAsk', () => {
  it('makes one explicit isolated request, shows only text, and hides reasoning and raw errors', async () => {
    const { client, request, pending } = fakeClient()
    const screen = await render(<Harness client={client} threadId="th-1"/>)
    try {
      expect(screen.host.textContent).toContain('前台快问')
      expect(screen.host.textContent).toContain('使用前台配置，不存历史。')
      expect(screen.host.querySelector('.ln-question-request')).not.toBeNull()
      expect(screen.host.querySelector('.ln-foreground-ask')).toBeNull()
      await typeInto(askInput(screen.host), '现在在忙什么？')
      await click(submitButton(screen.host))
      expect(pending).toHaveLength(1)
      expect(pending[0]?.method).toBe('chat.muse.fastloop')
      expect(pending[0]?.params).toEqual({ threadId: 'th-1', question: '现在在忙什么？', effort: 'off', isolate: true })
      expect('text' in (pending[0]?.params as Record<string, unknown>)).toBe(false)
      expect(request.mock.calls).toHaveLength(1)
      expect(screen.host.textContent).toContain('正在快问…')
      expect(voice.props?.disabled).toBe(true)

      await resolve(pending[0]!, { isolated: true, threadId: 'th-1', text: '前台回答正文', reasoning: '隐藏推理', finishReason: 'stop' })
      expect(answerOf(screen.host)?.textContent).toBe('前台回答正文')
      expect(voice.props?.reply).toBe('前台回答正文')
      expect(voice.props?.disabled).toBe(false)
      expect(screen.host.textContent).not.toContain('隐藏推理')
      expect(screen.host.textContent).not.toContain('finishReason')

      await typeInto(askInput(screen.host), '再问一次')
      await click(submitButton(screen.host))
      expect(pending).toHaveLength(2)
      await reject(pending[1]!, new Error('raw secret sk-xxx'))
      expect(answerOf(screen.host)).toBeNull()
      expect(screen.host.textContent).not.toContain('raw secret')
      expect(screen.host.textContent).not.toContain('sk-xxx')
      expect(screen.host.textContent).toContain('前台快问暂时没有回答，请稍后再试。')

      await typeInto(askInput(screen.host), '隔离校验')
      await click(submitButton(screen.host))
      expect(pending).toHaveLength(3)
      await resolve(pending[2]!, { isolated: false, threadId: 'th-1', text: '未隔离回答', reasoning: '未隔离推理' })
      expect(answerOf(screen.host)).toBeNull()
      expect(screen.host.textContent).not.toContain('未隔离回答')
      expect(screen.host.textContent).not.toContain('未隔离推理')
    } finally {
      await screen.unmount()
    }
  })

  it('rejects an old Core invalid_text response once without a fallback resend or text field', async () => {
    const { client, request, pending } = fakeClient()
    const screen = await render(<Harness client={client} threadId="th-1"/>)
    try {
      await typeInto(askInput(screen.host), '旧 Core 问题')
      await click(submitButton(screen.host))
      expect(pending).toHaveLength(1)
      await reject(pending[0]!, new Error('invalid_text'))
      expect(request.mock.calls).toHaveLength(1)
      expect(pending).toHaveLength(1)
      expect(request.mock.calls[0]?.[0]).toBe('chat.muse.fastloop')
      expect(request.mock.calls[0]?.[1]).toEqual({ threadId: 'th-1', question: '旧 Core 问题', effort: 'off', isolate: true })
      expect('text' in (request.mock.calls[0]?.[1] as Record<string, unknown>)).toBe(false)
      expect(screen.host.textContent).toContain('前台快问暂时没有回答，请稍后再试。')
      expect(screen.host.textContent).not.toContain('invalid_text')
    } finally {
      await screen.unmount()
    }
  })

  it('imports the current plain draft once without sending or changing the original draft', async () => {
    const { client, request, pending } = fakeClient()
    const screen = await render(<Harness client={client} threadId="th-1" draft="原草稿正文" plainText/>)
    try {
      const imports = screen.host.querySelectorAll<HTMLButtonElement>('[data-testid="foreground-ask-import"]')
      expect(imports).toHaveLength(1)
      expect(screen.host.querySelector('[data-testid="foreground-ask-bring"]')).toBeNull()
      await click(imports[0] as HTMLButtonElement)
      expect(askInput(screen.host).value).toBe('原草稿正文')
      expect(request).not.toHaveBeenCalled()
      expect(pending).toHaveLength(0)
    } finally {
      await screen.unmount()
    }
  })

  it('appends each dictation final fragment without overwriting new input, deduping repeats or auto-sending', async () => {
    const { client, request, pending } = fakeClient()
    const screen = await render(<Harness client={client} threadId="th-1"/>)
    try {
      expect(appendDictationText('', '你好')).toBe('你好')
      expect(appendDictationText('已有', '你好')).toBe('已有你好')
      expect(appendDictationText('你好', '你好')).toBe('你好你好')

      await typeInto(askInput(screen.host), '已有')
      await act(async () => { voice.props?.onText('你好') })
      expect(askInput(screen.host).value).toBe('已有你好')
      await act(async () => { voice.props?.onText('你好') })
      expect(askInput(screen.host).value).toBe('已有你好你好')
      await typeInto(askInput(screen.host), '已有你好你好新输入')
      await act(async () => { voice.props?.onText('世界') })
      expect(askInput(screen.host).value).toBe('已有你好你好新输入世界')
      expect(request).not.toHaveBeenCalled()
      expect(pending).toHaveLength(0)
    } finally {
      await screen.unmount()
    }
  })

  it('ignores IME Enter, ordinary form submit and repeated clicks without double-posting', async () => {
    const { client, pending } = fakeClient()
    const screen = await render(<Harness client={client} threadId="th-1"/>)
    try {
      await typeInto(askInput(screen.host), '连续点击')
      await click(submitButton(screen.host))
      await click(submitButton(screen.host))
      expect(pending).toHaveLength(1)

      await resolve(pending[0]!, { isolated: true, threadId: 'th-1', text: '回答一' })
      await typeInto(askInput(screen.host), '输入法问题')
      await act(async () => { askInput(screen.host).dispatchEvent(new Event('compositionstart', { bubbles: true })) })
      await press(askInput(screen.host), 'Enter')
      expect(pending).toHaveLength(1)
      await act(async () => { askInput(screen.host).dispatchEvent(new Event('compositionend', { bubbles: true })) })
      const form = screen.host.querySelector('form') as HTMLFormElement
      const submitEvent = new Event('submit', { bubbles: true, cancelable: true })
      await act(async () => { form.dispatchEvent(submitEvent) })
      expect(submitEvent.defaultPrevented).toBe(true)
      expect(pending).toHaveLength(1)
      await press(askInput(screen.host), 'Enter')
      expect(pending).toHaveLength(2)
      await click(submitButton(screen.host))
      await click(submitButton(screen.host))
      expect(pending).toHaveLength(2)
    } finally {
      await screen.unmount()
    }
  })

  it('keeps the newest answer when concurrent requests settle out of order', async () => {
    const { client, pending } = fakeClient()
    const screen = await render(<Harness client={client} threadId="th-1"/>)
    try {
      await typeInto(askInput(screen.host), '第一问')
      await click(submitButton(screen.host))
      await typeInto(askInput(screen.host), '第二问')
      await click(submitButton(screen.host))
      expect(pending).toHaveLength(2)
      await resolve(pending[0]!, { isolated: true, threadId: 'th-1', text: '旧回答' })
      expect(answerOf(screen.host)).toBeNull()
      await resolve(pending[1]!, { isolated: true, threadId: 'th-1', text: '新回答' })
      expect(answerOf(screen.host)?.textContent).toBe('新回答')
      expect(screen.host.textContent).not.toContain('旧回答')
    } finally {
      await screen.unmount()
    }
  })

  it('expires stale requests and ignores their late answers', async () => {
    const { client, pending } = fakeClient()
    const screen = await render(<Harness client={client} threadId="th-1" timeoutMs={10}/>)
    try {
      await typeInto(askInput(screen.host), '会过时的问题')
      await click(submitButton(screen.host))
      expect(pending).toHaveLength(1)
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)) })
      expect(screen.host.textContent).toContain('这次问答已过期，请重新提问。')
      await resolve(pending[0]!, { isolated: true, threadId: 'th-1', text: '迟到回答' })
      expect(answerOf(screen.host)).toBeNull()
      expect(screen.host.textContent).not.toContain('迟到回答')
    } finally {
      await screen.unmount()
    }
  })

  it('immediately hides old answers and ignores late replies after thread, client, run or epoch changes', async () => {
    const first = fakeClient()
    const second = fakeClient()
    const screen = await render(<Harness client={first.client} threadId="th-1" scopeKey="run-1:7"/>)
    try {
      await typeInto(askInput(screen.host), '第一轮问题')
      await click(submitButton(screen.host))
      await resolve(first.pending[0]!, { isolated: true, threadId: 'th-1', text: '旧答案' })
      expect(answerOf(screen.host)?.textContent).toBe('旧答案')

      await screen.rerender(<Harness client={first.client} threadId="th-1" scopeKey="run-1:8"/>)
      expect(answerOf(screen.host)).toBeNull()
      expect(screen.host.textContent).not.toContain('旧答案')
      expect(askInput(screen.host).value).toBe('')

      await typeInto(askInput(screen.host), '旧线程问题')
      await click(submitButton(screen.host))
      expect(first.pending).toHaveLength(2)
      await screen.rerender(<Harness client={first.client} threadId="th-2" scopeKey="run-2:8"/>)
      expect(askInput(screen.host).value).toBe('')
      await resolve(first.pending[1]!, { isolated: true, threadId: 'th-1', text: '旧线程回答' })
      expect(screen.host.textContent).not.toContain('旧线程回答')

      await typeInto(askInput(screen.host), '旧连接问题')
      await click(submitButton(screen.host))
      expect(first.pending).toHaveLength(3)
      await screen.rerender(<Harness client={second.client} threadId="th-2" scopeKey="run-2:8"/>)
      expect(askInput(screen.host).value).toBe('')
      await typeInto(askInput(screen.host), '新连接问题')
      await click(submitButton(screen.host))
      expect(second.pending).toHaveLength(1)
      await resolve(first.pending[2]!, { isolated: true, threadId: 'th-2', text: '旧连接回答' })
      expect(screen.host.textContent).not.toContain('旧连接回答')
      await resolve(second.pending[0]!, { isolated: true, threadId: 'th-2', text: '新连接回答' })
      expect(answerOf(screen.host)?.textContent).toBe('新连接回答')
    } finally {
      await screen.unmount()
    }
  })
})
