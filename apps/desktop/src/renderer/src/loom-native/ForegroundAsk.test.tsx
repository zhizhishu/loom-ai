// @vitest-environment happy-dom
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ThreadClient } from '../camp-client'
import { ForegroundAsk, appendDictationText, foregroundAskParams, readForegroundAskAnswer, readForegroundAskCacheReadTokens, useForegroundAsk, type ForegroundAskController } from './ForegroundAsk'
import { subagentUsageText } from './subagent-usage'

type VoiceProps = { onText(value: string): void; reply?: string; disabled?: boolean }
const voice = vi.hoisted(() => ({
  props: null as null | VoiceProps,
  instances: [] as Array<{ props: VoiceProps; disposed: boolean }>,
  onDisposeText: null as string | null
}))
vi.mock('./VoiceDraft', async () => {
  const { useEffect, useRef } = await import('react')
  return {
    VoiceDraft: (props: VoiceProps) => {
      const record = useRef<{ props: VoiceProps; disposed: boolean } | null>(null)
      if (!record.current) {
        record.current = { props, disposed: false }
        voice.instances.push(record.current)
      }
      record.current.props = props
      voice.props = props
      useEffect(() => () => {
        const late = voice.onDisposeText
        voice.onDisposeText = null
        // Simulate a final transcript callback arriving before dispose completes.
        if (late) record.current?.props.onText(late)
        if (record.current) record.current.disposed = true
      }, [])
      return null
    }
  }
})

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

function Harness({ client, threadId, scopeKey = null, timeoutMs = 30_000, draft = '', plainText = false,
  canSupplement = false, onSupplement, supplementKey = null, canStartNewTask = false, onStartNewTask,
  canBringAnswerToDraft, onBringAnswerToDraft }: {
  client: ThreadClient | null
  threadId: string | null
  scopeKey?: string | null
  timeoutMs?: number
  draft?: string
  plainText?: boolean
  canSupplement?: boolean
  onSupplement?(): void
  supplementKey?: string | null
  canStartNewTask?: boolean
  onStartNewTask?(): void
  canBringAnswerToDraft?: boolean
  onBringAnswerToDraft?(answer: string, scope: string): void
}) {
  const controller = useForegroundAsk({ client, threadId, scopeKey, timeoutMs })
  // Mirror production ConversationView: the foreground surface is keyed by the full scope identity.
  return <ForegroundAsk key={scopeKey} controller={controller} draft={draft} plainText={plainText}
    canSupplement={canSupplement} onSupplement={onSupplement} supplementKey={supplementKey}
    canStartNewTask={canStartNewTask} onStartNewTask={onStartNewTask}
    canBringAnswerToDraft={canBringAnswerToDraft} onBringAnswerToDraft={onBringAnswerToDraft}/>
}

function fakeController(overrides: Partial<ForegroundAskController> = {}): ForegroundAskController {
  return {
    scope: 'client-1:th-1:run-1:7',
    text: '当前问题',
    answer: '公开答复正文',
    status: 'answered',
    pending: false,
    cancelWait: vi.fn(),
    setText: vi.fn(),
    ask: vi.fn(async () => {}),
    ...overrides
  }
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
const bringButton = (host: HTMLElement): HTMLButtonElement | null =>
  host.querySelector<HTMLButtonElement>('[data-testid="foreground-ask-bring"]')
function reactOnClick(element: HTMLElement): (() => void) | null {
  const key = Object.keys(element).find(key => key.startsWith('__reactProps$'))
  const props = key ? (element as unknown as Record<string, { onClick?: () => void }>)[key] : undefined
  return props?.onClick ?? null
}

beforeEach(() => { voice.props = null; voice.instances = []; voice.onDisposeText = null })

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
      expect(screen.host.querySelectorAll('.ln-composer')).toHaveLength(1)
      expect(askInput(screen.host).closest('.ln-composer')).toBe(screen.host.querySelector('[data-testid="foreground-ask"]'))
      expect(screen.host.querySelector('.ln-question-request')).toBeNull()
      expect(askInput(screen.host).closest('.ln-qa-composer')).not.toBeNull()
      expect(screen.host.querySelectorAll('.ln-foreground-modes > button')).toHaveLength(3)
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

  it('offers bring-to-draft only after an opted-in answered non-pending reply and passes the full public answer and scope on click', async () => {
    const { client, request, pending } = fakeClient()
    const onBringAnswerToDraft = vi.fn()
    const screen = await render(<Harness client={client} threadId="th-1" scopeKey="run-1:7"
      canBringAnswerToDraft onBringAnswerToDraft={onBringAnswerToDraft}/>)
    try {
      expect(bringButton(screen.host)).toBeNull()
      await typeInto(askInput(screen.host), '问题文本不应被带回')
      await click(submitButton(screen.host))
      expect(bringButton(screen.host)).toBeNull()
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()

      await resolve(pending[0]!, { isolated: true, threadId: 'th-1', text: '  公开答复正文  ', reasoning: '私有推理' })
      expect(screen.host.textContent).toContain('使用前台配置，不存历史。')
      const bring = bringButton(screen.host)
      expect(bring).not.toBeNull()
      expect(bring?.textContent).toBe('带回草稿')
      expect(bring?.className).toContain('ln-action')
      expect(bring?.title).toBe('仅在点击后把公开答复带回草稿')
      expect(bring?.disabled).toBe(false)
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()
      expect(request).toHaveBeenCalledTimes(1)

      await click(bring as HTMLButtonElement)
      expect(onBringAnswerToDraft).toHaveBeenCalledTimes(1)
      const [answer, scope] = onBringAnswerToDraft.mock.calls[0] as [string, string]
      expect(answer).toBe('  公开答复正文  ')
      expect(answer).not.toContain('私有推理')
      expect(answer).not.toContain('问题文本不应被带回')
      expect(scope).toMatch(/^[^:]+:th-1:run-1:7$/)
      expect(request).toHaveBeenCalledTimes(1)
      expect(askInput(screen.host).value).toBe('问题文本不应被带回')
      expect(answerOf(screen.host)?.textContent).toBe('  公开答复正文  ')
    } finally {
      await screen.unmount()
    }
  })

  it('passes the exact current controller answer and scope once and rejects a mutated stale controller', async () => {
    const onBringAnswerToDraft = vi.fn()
    const controller = fakeController({ scope: 'client-9:th-9:run-9:42', answer: '  完整公开答复  ' })
    const screen = await render(<ForegroundAsk controller={controller} draft="" plainText={false}
      canBringAnswerToDraft onBringAnswerToDraft={onBringAnswerToDraft}/>)
    try {
      const bring = bringButton(screen.host)
      expect(bring).not.toBeNull()
      await click(bring as HTMLButtonElement)
      expect(onBringAnswerToDraft).toHaveBeenCalledTimes(1)
      expect(onBringAnswerToDraft).toHaveBeenCalledWith('  完整公开答复  ', 'client-9:th-9:run-9:42')

      const stale = fakeController({ scope: 'scope-a', answer: 'A 公开答复' })
      await screen.rerender(<ForegroundAsk controller={stale} draft="" plainText={false}
        canBringAnswerToDraft onBringAnswerToDraft={onBringAnswerToDraft}/>)
      const staleBring = bringButton(screen.host) as HTMLButtonElement
      stale.scope = 'scope-b'
      stale.answer = 'B 私有变化'
      await click(staleBring)
      expect(onBringAnswerToDraft).toHaveBeenCalledTimes(1)
    } finally {
      await screen.unmount()
    }
  })

  it('hides bring-to-draft without both host props and never delivers when the host disables it', async () => {
    const first = fakeClient()
    const plain = await render(<Harness client={first.client} threadId="th-1"/>)
    try {
      await typeInto(askInput(plain.host), '默认不显示')
      await click(submitButton(plain.host))
      await resolve(first.pending[0]!, { isolated: true, threadId: 'th-1', text: '默认回答' })
      expect(bringButton(plain.host)).toBeNull()
    } finally {
      await plain.unmount()
    }

    const onBringAnswerToDraft = vi.fn()
    const disabled = await render(<Harness client={first.client} threadId="th-1" scopeKey="run-1:7"
      canBringAnswerToDraft={false} onBringAnswerToDraft={onBringAnswerToDraft}/>)
    try {
      await typeInto(askInput(disabled.host), '禁用不投递')
      await click(submitButton(disabled.host))
      expect(first.pending).toHaveLength(2)
      await resolve(first.pending[1]!, { isolated: true, threadId: 'th-1', text: '禁用回答' })
      const bring = bringButton(disabled.host)
      expect(bring).not.toBeNull()
      expect(bring?.disabled).toBe(true)
      await click(bring as HTMLButtonElement)
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()
      await act(async () => {
        bring?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      })
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()
    } finally {
      await disabled.unmount()
    }

    const callbackOnly = await render(<Harness client={first.client} threadId="th-1" scopeKey="run-1:7"
      onBringAnswerToDraft={onBringAnswerToDraft}/>)
    try {
      await typeInto(askInput(callbackOnly.host), '缺开关')
      await click(submitButton(callbackOnly.host))
      expect(first.pending).toHaveLength(3)
      await resolve(first.pending[2]!, { isolated: true, threadId: 'th-1', text: '缺开关回答' })
      expect(bringButton(callbackOnly.host)).toBeNull()
    } finally {
      await callbackOnly.unmount()
    }
  })

  it('never offers or delivers while pending, failed, expired or after a late answer', async () => {
    const { client, pending } = fakeClient()
    const onBringAnswerToDraft = vi.fn()
    const screen = await render(<Harness client={client} threadId="th-1" timeoutMs={10}
      canBringAnswerToDraft onBringAnswerToDraft={onBringAnswerToDraft}/>)
    try {
      await typeInto(askInput(screen.host), '会过期')
      await click(submitButton(screen.host))
      expect(bringButton(screen.host)).toBeNull()
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)) })
      expect(screen.host.textContent).toContain('这次问答已过期，请重新提问。')
      expect(bringButton(screen.host)).toBeNull()
      await resolve(pending[0]!, { isolated: true, threadId: 'th-1', text: '迟到回答' })
      expect(answerOf(screen.host)).toBeNull()
      expect(bringButton(screen.host)).toBeNull()
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()
    } finally {
      await screen.unmount()
    }

    const failedClient = fakeClient()
    const failed = await render(<Harness client={failedClient.client} threadId="th-1"
      canBringAnswerToDraft onBringAnswerToDraft={onBringAnswerToDraft}/>)
    try {
      await typeInto(askInput(failed.host), '失败问题')
      await click(submitButton(failed.host))
      expect(bringButton(failed.host)).toBeNull()
      await reject(failedClient.pending[0]!, new Error('失败'))
      expect(bringButton(failed.host)).toBeNull()
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()
    } finally {
      await failed.unmount()
    }

    const pendingController = fakeController({ status: 'answered', pending: true })
    const pendingScreen = await render(<ForegroundAsk controller={pendingController} draft="" plainText={false}
      canBringAnswerToDraft onBringAnswerToDraft={onBringAnswerToDraft}/>)
    try {
      expect(bringButton(pendingScreen.host)).toBeNull()
    } finally {
      await pendingScreen.unmount()
    }
  })

  it('never delivers an old-scope answer and arms only the new scope after switching', async () => {
    const first = fakeClient()
    const onBringAnswerToDraft = vi.fn()
    const screen = await render(<Harness client={first.client} threadId="th-1" scopeKey="run-1:7"
      canBringAnswerToDraft onBringAnswerToDraft={onBringAnswerToDraft}/>)
    try {
      await typeInto(askInput(screen.host), '旧作用域问题')
      await click(submitButton(screen.host))
      await resolve(first.pending[0]!, { isolated: true, threadId: 'th-1', text: '旧作用域回答' })
      expect(bringButton(screen.host)).not.toBeNull()

      await typeInto(askInput(screen.host), '旧作用域迟到问题')
      await click(submitButton(screen.host))
      expect(first.pending).toHaveLength(2)
      await screen.rerender(<Harness client={first.client} threadId="th-1" scopeKey="run-1:8"
        canBringAnswerToDraft onBringAnswerToDraft={onBringAnswerToDraft}/>)
      expect(answerOf(screen.host)).toBeNull()
      expect(bringButton(screen.host)).toBeNull()
      await resolve(first.pending[1]!, { isolated: true, threadId: 'th-1', text: '旧作用域迟到回答' })
      expect(answerOf(screen.host)).toBeNull()
      expect(bringButton(screen.host)).toBeNull()
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()

      await typeInto(askInput(screen.host), '新作用域问题')
      await click(submitButton(screen.host))
      expect(first.pending).toHaveLength(3)
      await resolve(first.pending[2]!, { isolated: true, threadId: 'th-1', text: '新作用域回答' })
      const bring = bringButton(screen.host)
      expect(bring).not.toBeNull()
      await click(bring as HTMLButtonElement)
      expect(onBringAnswerToDraft).toHaveBeenCalledTimes(1)
      expect(onBringAnswerToDraft).toHaveBeenCalledWith('新作用域回答', expect.stringMatching(/:th-1:run-1:8$/))
    } finally {
      await screen.unmount()
    }
  })

  it('delivers once for repeated rapid clicks and re-arms only for a new answered result', async () => {
    const { client, pending } = fakeClient()
    const onBringAnswerToDraft = vi.fn()
    const screen = await render(<Harness client={client} threadId="th-1" scopeKey="run-1:7"
      canBringAnswerToDraft onBringAnswerToDraft={onBringAnswerToDraft}/>)
    try {
      await typeInto(askInput(screen.host), '第一次问')
      await click(submitButton(screen.host))
      await resolve(pending[0]!, { isolated: true, threadId: 'th-1', text: '同一答复' })
      const bring = bringButton(screen.host) as HTMLButtonElement
      expect(bring).not.toBeNull()
      await act(async () => { bring.click(); bring.click(); bring.click() })
      expect(onBringAnswerToDraft).toHaveBeenCalledTimes(1)
      await click(bring)
      expect(onBringAnswerToDraft).toHaveBeenCalledTimes(1)

      await typeInto(askInput(screen.host), '第二次问')
      await click(submitButton(screen.host))
      expect(bringButton(screen.host)).toBeNull()
      await resolve(pending[1]!, { isolated: true, threadId: 'th-1', text: '同一答复' })
      const nextBring = bringButton(screen.host) as HTMLButtonElement
      expect(nextBring).not.toBeNull()
      expect(nextBring.disabled).toBe(false)
      await click(nextBring)
      expect(onBringAnswerToDraft).toHaveBeenCalledTimes(2)
    } finally {
      await screen.unmount()
    }
  })

  it('re-enables the bring action when the host flips canBringAnswerToDraft to true without changing the answer', async () => {
    const { client, pending } = fakeClient()
    const onBringAnswerToDraft = vi.fn()
    const props = (canBringAnswerToDraft: boolean) => ({ client, threadId: 'th-1', scopeKey: 'run-1:7',
      canBringAnswerToDraft, onBringAnswerToDraft })
    const screen = await render(<Harness {...props(false)}/>)
    try {
      await typeInto(askInput(screen.host), '开关问题')
      await click(submitButton(screen.host))
      await resolve(pending[0]!, { isolated: true, threadId: 'th-1', text: '开关回答' })
      expect(bringButton(screen.host)?.disabled).toBe(true)
      await screen.rerender(<Harness {...props(true)}/>)
      const bring = bringButton(screen.host)
      expect(bring?.disabled).toBe(false)
      await click(bring as HTMLButtonElement)
      expect(onBringAnswerToDraft).toHaveBeenCalledTimes(1)
      expect(onBringAnswerToDraft).toHaveBeenCalledWith('开关回答', expect.stringMatching(/:th-1:run-1:7$/))
    } finally {
      await screen.unmount()
    }
  })

  it('hides the bring action while the supplement route is active and keeps the answer on returning to quick ask', async () => {
    const { client, request, pending } = fakeClient()
    const onBringAnswerToDraft = vi.fn()
    const onSupplement = vi.fn(), onStartNewTask = vi.fn()
    const screen = await render(<Harness client={client} threadId="th-1" scopeKey="run-1:7"
      draft="补充：只看桌面" plainText canSupplement onSupplement={onSupplement} supplementKey="run-1:7"
      canStartNewTask onStartNewTask={onStartNewTask} canBringAnswerToDraft onBringAnswerToDraft={onBringAnswerToDraft}/>)
    try {
      await typeInto(askInput(screen.host), '快问问题')
      await click(submitButton(screen.host))
      await resolve(pending[0]!, { isolated: true, threadId: 'th-1', text: '快问回答' })
      expect(bringButton(screen.host)).not.toBeNull()

      await click(screen.host.querySelector<HTMLButtonElement>('[data-testid="foreground-mode-new-task"]') as HTMLButtonElement)
      expect(onStartNewTask).toHaveBeenCalledTimes(1)
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm"]')).toBeNull()
      expect(answerOf(screen.host)?.textContent).toBe('快问回答')
      expect(bringButton(screen.host)).not.toBeNull()
      await click(screen.host.querySelector<HTMLButtonElement>('[data-testid="foreground-mode-supplement"]') as HTMLButtonElement)
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm"]')).not.toBeNull()
      expect(bringButton(screen.host)).toBeNull()
      await click(screen.host.querySelector<HTMLButtonElement>('[data-testid="foreground-mode-ask"]') as HTMLButtonElement)
      expect(answerOf(screen.host)?.textContent).toBe('快问回答')
      expect(bringButton(screen.host)).not.toBeNull()
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()
      expect(onSupplement).not.toHaveBeenCalled()
      expect(onStartNewTask).toHaveBeenCalledTimes(1)
      expect(request).toHaveBeenCalledTimes(1)
      expect(askInput(screen.host).value).toBe('快问问题')
    } finally {
      await screen.unmount()
    }
  })

  it('rejects bring-to-draft during IME composition without consuming the latch, then delivers after compositionend', async () => {
    const { client, pending } = fakeClient()
    const onBringAnswerToDraft = vi.fn()
    const screen = await render(<Harness client={client} threadId="th-1" scopeKey="run-1:7"
      canBringAnswerToDraft onBringAnswerToDraft={onBringAnswerToDraft}/>)
    try {
      await typeInto(askInput(screen.host), '输入法问题')
      await click(submitButton(screen.host))
      await resolve(pending[0]!, { isolated: true, threadId: 'th-1', text: '输入法答复' })
      const bring = bringButton(screen.host) as HTMLButtonElement
      expect(bring).not.toBeNull()
      await act(async () => { askInput(screen.host).dispatchEvent(new Event('compositionstart', { bubbles: true })) })
      await click(bring)
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()
      await click(bring)
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()
      await act(async () => { askInput(screen.host).dispatchEvent(new Event('compositionend', { bubbles: true })) })
      await click(bring)
      expect(onBringAnswerToDraft).toHaveBeenCalledTimes(1)
      expect(onBringAnswerToDraft).toHaveBeenCalledWith('输入法答复', expect.stringMatching(/:th-1:run-1:7$/))
      await click(bring)
      expect(onBringAnswerToDraft).toHaveBeenCalledTimes(1)
    } finally {
      await screen.unmount()
    }
  })

  it('does not offer or deliver a blank scope or blank answer', async () => {
    const onBringAnswerToDraft = vi.fn()
    const cases = [
      { scope: 'scope-a', answer: '' },
      { scope: 'scope-a', answer: '   \n\t ' },
      { scope: '', answer: '公开答复' },
      { scope: '   ', answer: '公开答复' }
    ]
    for (const overrides of cases) {
      const screen = await render(<ForegroundAsk controller={fakeController(overrides)} draft="" plainText={false}
        canBringAnswerToDraft onBringAnswerToDraft={onBringAnswerToDraft}/>)
      try {
        expect(bringButton(screen.host)).toBeNull()
      } finally {
        await screen.unmount()
      }
    }
    expect(onBringAnswerToDraft).not.toHaveBeenCalled()
  })

  it('never revives a stale event handler after disable, unmount or scope A→B→A', async () => {
    const onBringAnswerToDraft = vi.fn()
    const renderWith = (controller: ForegroundAskController, canBringAnswerToDraft = true) =>
      <ForegroundAsk controller={controller} draft="" plainText={false}
        canBringAnswerToDraft={canBringAnswerToDraft} onBringAnswerToDraft={onBringAnswerToDraft}/>

    const disabledController = fakeController({ scope: 'scope-d', answer: '禁用前答复' })
    const disabledScreen = await render(renderWith(disabledController))
    try {
      const oldDisabledHandler = reactOnClick(bringButton(disabledScreen.host) as HTMLElement)
      expect(oldDisabledHandler).not.toBeNull()
      await disabledScreen.rerender(renderWith(disabledController, false))
      await act(async () => { oldDisabledHandler!() })
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()
      await disabledScreen.rerender(renderWith(disabledController, true))
      await act(async () => { oldDisabledHandler!() })
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()
      await click(bringButton(disabledScreen.host) as HTMLButtonElement)
      expect(onBringAnswerToDraft).toHaveBeenCalledTimes(1)
    } finally {
      await disabledScreen.unmount()
    }

    onBringAnswerToDraft.mockClear()
    const unmountController = fakeController({ scope: 'scope-u', answer: '卸载答复' })
    const unmountScreen = await render(renderWith(unmountController))
    const unmountHandler = reactOnClick(bringButton(unmountScreen.host) as HTMLElement)
    expect(unmountHandler).not.toBeNull()
    await unmountScreen.unmount()
    await act(async () => { unmountHandler!() })
    expect(onBringAnswerToDraft).not.toHaveBeenCalled()

    const controllerA1 = fakeController({ scope: 'scope-a', answer: 'A 答复' })
    const screen = await render(renderWith(controllerA1))
    try {
      const oldAHandler = reactOnClick(bringButton(screen.host) as HTMLElement)
      expect(oldAHandler).not.toBeNull()
      await screen.rerender(renderWith(fakeController({ scope: 'scope-b', answer: 'B 答复' })))
      await screen.rerender(renderWith(fakeController({ scope: 'scope-a', answer: 'A 答复' })))
      await act(async () => { oldAHandler!() })
      expect(onBringAnswerToDraft).not.toHaveBeenCalled()
      await click(bringButton(screen.host) as HTMLButtonElement)
      expect(onBringAnswerToDraft).toHaveBeenCalledTimes(1)
      expect(onBringAnswerToDraft).toHaveBeenCalledWith('A 答复', 'scope-a')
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
      await click(submitButton(screen.host))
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

  it('starts a new task with one click and keeps supplement behind an explicit re-entry-locked confirmation', async () => {
    const { client, request, pending } = fakeClient()
    const onSupplement = vi.fn(), onStartNewTask = vi.fn()
    const screen = await render(<Harness client={client} threadId="th-1" draft="补充：只看桌面" plainText
      canSupplement={true} onSupplement={onSupplement} supplementKey="run-1:7"
      canStartNewTask={true} onStartNewTask={onStartNewTask}/>)
    try {
      const mode = (id: string) => screen.host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`) as HTMLButtonElement
      const confirm = () => screen.host.querySelector<HTMLButtonElement>('[data-testid="foreground-route-confirm-button"]')
      expect(mode('foreground-mode-ask').getAttribute('aria-pressed')).toBe('true')
      expect(mode('foreground-mode-supplement').disabled).toBe(false)
      expect(mode('foreground-mode-new-task').disabled).toBe(false)
      expect(mode('foreground-mode-new-task').textContent).toBe('用原稿新建对话')
      expect(mode('foreground-mode-new-task').hasAttribute('aria-pressed')).toBe(false)
      expect(confirm()).toBeNull()
      await typeInto(askInput(screen.host), '自己的快问输入')

      await click(mode('foreground-mode-new-task'))
      expect(onStartNewTask).toHaveBeenCalledTimes(1)
      expect(onStartNewTask.mock.calls[0]).toEqual([])
      expect(onSupplement).not.toHaveBeenCalled()
      expect(request).not.toHaveBeenCalled()
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm"]')).toBeNull()
      expect(screen.host.querySelector('[data-testid="foreground-ask-input"]')).not.toBeNull()
      expect(askInput(screen.host).value).toBe('自己的快问输入')

      await click(mode('foreground-mode-supplement'))
      expect(mode('foreground-mode-supplement').getAttribute('aria-pressed')).toBe('true')
      expect(onSupplement).not.toHaveBeenCalled()
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm"]')).not.toBeNull()
      expect(screen.host.textContent).toContain('补充：只看桌面')
      const confirmButton = confirm() as HTMLButtonElement
      expect(confirmButton.disabled).toBe(false)
      await act(async () => { confirmButton.click(); confirmButton.click() })
      expect(onSupplement).toHaveBeenCalledTimes(1)
      expect(onStartNewTask).toHaveBeenCalledTimes(1)
      expect(request).not.toHaveBeenCalled()
      expect(pending).toHaveLength(0)
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm"]')).toBeNull()

      await click(mode('foreground-mode-ask'))
      expect(mode('foreground-mode-ask').getAttribute('aria-pressed')).toBe('true')
      expect(screen.host.querySelector('[data-testid="foreground-ask-input"]')).not.toBeNull()
      expect(askInput(screen.host).value).toBe('自己的快问输入')
      // A fresh selection and confirmation are still possible after the double click.
      await click(mode('foreground-mode-supplement'))
      expect(onSupplement).toHaveBeenCalledTimes(1)
      await click(confirm()!)
      expect(onSupplement).toHaveBeenCalledTimes(2)
    } finally {
      await screen.unmount()
    }
  })

  it('disables both draft actions for non-plain input and keeps quick ask usable', async () => {
    const { client, request } = fakeClient()
    const onSupplement = vi.fn(), onStartNewTask = vi.fn()
    const screen = await render(<Harness client={client} threadId="th-1" draft="带附件的草稿" plainText={false}
      canSupplement={true} onSupplement={onSupplement} supplementKey="run-1:7"
      canStartNewTask={true} onStartNewTask={onStartNewTask}/>)
    try {
      const supplement = screen.host.querySelector<HTMLButtonElement>('[data-testid="foreground-mode-supplement"]') as HTMLButtonElement
      const newTask = screen.host.querySelector<HTMLButtonElement>('[data-testid="foreground-mode-new-task"]') as HTMLButtonElement
      expect(supplement.disabled).toBe(true)
      expect(newTask.disabled).toBe(true)
      await click(supplement)
      await click(newTask)
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm"]')).toBeNull()
      expect(onSupplement).not.toHaveBeenCalled()
      expect(onStartNewTask).not.toHaveBeenCalled()
      await typeInto(askInput(screen.host), '后台还好吗？')
      await press(askInput(screen.host), 'Enter')
      expect(request).toHaveBeenCalledTimes(1)
      expect(request.mock.calls[0]?.[0]).toBe('chat.muse.fastloop')
    } finally {
      await screen.unmount()
    }
  })

  it('disables only supplement when supplementKey is absent on a plain draft and keeps one-click new-task and quick ask usable', async () => {
    const { client, request } = fakeClient()
    const onSupplement = vi.fn(), onStartNewTask = vi.fn()
    const screen = await render(<Harness client={client} threadId="th-1" draft="补充：只看桌面" plainText={true}
      canSupplement={true} onSupplement={onSupplement} canStartNewTask={true} onStartNewTask={onStartNewTask}/>)
    try {
      const mode = (id: string) => screen.host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`) as HTMLButtonElement
      expect(mode('foreground-mode-supplement').disabled).toBe(true)
      expect(mode('foreground-mode-new-task').disabled).toBe(false)
      await click(mode('foreground-mode-supplement'))
      expect(onSupplement).not.toHaveBeenCalled()
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm"]')).toBeNull()
      await click(mode('foreground-mode-new-task'))
      expect(onStartNewTask).toHaveBeenCalledTimes(1)
      expect(onStartNewTask.mock.calls[0]).toEqual([])
      expect(onSupplement).not.toHaveBeenCalled()
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm"]')).toBeNull()
      await click(mode('foreground-mode-ask'))
      await typeInto(askInput(screen.host), '仍可快问')
      await press(askInput(screen.host), 'Enter')
      expect(request).toHaveBeenCalledTimes(1)
      expect(request.mock.calls[0]?.[0]).toBe('chat.muse.fastloop')
    } finally { await screen.unmount() }
  })

  it('retires an active supplement route on client or epoch change and requires reselection', async () => {
    const first = fakeClient(), second = fakeClient()
    const onSupplement = vi.fn(), onStartNewTask = vi.fn()
    const props = (client: ThreadClient, scopeKey: string, supplementKey: string) => ({ client, threadId: 'th-1',
      scopeKey, draft: '补充：只看桌面', plainText: true, canSupplement: true, onSupplement, supplementKey,
      canStartNewTask: true, onStartNewTask })
    const screen = await render(<Harness {...props(first.client, 'run-1:7', 'th-1:run-1:7')}/>)
    try {
      const mode = (id: string) => screen.host.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`) as HTMLButtonElement
      const confirm = () => screen.host.querySelector<HTMLButtonElement>('[data-testid="foreground-route-confirm-button"]')
      await click(mode('foreground-mode-supplement'))
      expect(mode('foreground-mode-supplement').getAttribute('aria-pressed')).toBe('true')
      expect(confirm()).not.toBeNull()
      await screen.rerender(<Harness {...props(first.client, 'run-1:8', 'th-1:run-1:8')}/>)
      expect(onSupplement).not.toHaveBeenCalled()
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm"]')).toBeNull()
      expect(mode('foreground-mode-ask').getAttribute('aria-pressed')).toBe('true')
      await click(mode('foreground-mode-supplement'))
      expect(onSupplement).not.toHaveBeenCalled()
      expect(confirm()).not.toBeNull()
      await screen.rerender(<Harness {...props(second.client, 'run-1:8', 'th-1:run-1:8')}/>)
      expect(screen.host.querySelector('[data-testid="foreground-route-confirm"]')).toBeNull()
      expect(onSupplement).not.toHaveBeenCalled()
      expect(onStartNewTask).not.toHaveBeenCalled()
      await click(mode('foreground-mode-new-task'))
      expect(onStartNewTask).toHaveBeenCalledTimes(1)
      expect(onStartNewTask.mock.calls[0]).toEqual([])
      expect(onSupplement).not.toHaveBeenCalled()
    } finally { await screen.unmount() }
  })

  it('unmounts VoiceDraft on connection or same-run epoch change and ignores late dictation from the old scope', async () => {
    const first = fakeClient(), second = fakeClient()
    const screen = await render(<Harness client={first.client} threadId="th-1" scopeKey="run-1:7"/>)
    try {
      expect(voice.instances).toHaveLength(1)
      const oldVoice = voice.instances[0]!
      expect(oldVoice.disposed).toBe(false)
      await typeInto(askInput(screen.host), '新作用域已有输入')
      voice.onDisposeText = '卸载前迟到语音'
      await screen.rerender(<Harness client={first.client} threadId="th-1" scopeKey="run-1:8"/>)
      expect(oldVoice.disposed).toBe(true)
      expect(voice.instances).toHaveLength(2)
      expect(askInput(screen.host).value).toBe('')
      expect(screen.host.textContent).not.toContain('卸载前迟到语音')
      await act(async () => { oldVoice.props.onText('旧纪元迟到语音') })
      expect(askInput(screen.host).value).toBe('')
      expect(screen.host.textContent).not.toContain('旧纪元迟到语音')
      await typeInto(askInput(screen.host), '当前输入保留')
      const currentVoice = voice.instances[1]!
      await act(async () => { currentVoice.props.onText('当前语音') })
      expect(askInput(screen.host).value).toBe('当前输入保留当前语音')
      await screen.rerender(<Harness client={second.client} threadId="th-1" scopeKey="run-1:8"/>)
      expect(currentVoice.disposed).toBe(true)
      expect(voice.instances).toHaveLength(3)
      await act(async () => { currentVoice.props.onText('旧连接迟到语音') })
      expect(askInput(screen.host).value).toBe('')
      expect(screen.host.textContent).not.toContain('旧连接迟到语音')
    } finally { await screen.unmount() }
  })

  it('rejects an earlier A generation after switching A→B→A for both dictation and late answers', async () => {
    const first = fakeClient()
    const screen = await render(<Harness client={first.client} threadId="th-1" scopeKey="run-1:7"/>)
    try {
      const oldVoice = voice.instances[0]!
      await typeInto(askInput(screen.host), '第一代 A 问题')
      await click(submitButton(screen.host))
      expect(first.pending).toHaveLength(1)
      await screen.rerender(<Harness client={first.client} threadId="th-1" scopeKey="run-1:8"/>)
      await screen.rerender(<Harness client={first.client} threadId="th-1" scopeKey="run-1:7"/>)
      expect(voice.instances).toHaveLength(3)
      expect(askInput(screen.host).value).toBe('')
      await typeInto(askInput(screen.host), '第三代 A 输入')
      await act(async () => { oldVoice.props.onText('第一代 A 语音') })
      expect(askInput(screen.host).value).toBe('第三代 A 输入')
      expect(screen.host.textContent).not.toContain('第一代 A 语音')
      await resolve(first.pending[0]!, { isolated: true, threadId: 'th-1', text: '第一代 A 回答' })
      expect(answerOf(screen.host)).toBeNull()
      expect(screen.host.textContent).not.toContain('第一代 A 回答')
      const currentVoice = voice.instances[2]!
      await act(async () => { currentVoice.props.onText('当前代语音') })
      expect(askInput(screen.host).value).toBe('第三代 A 输入当前代语音')
    } finally { await screen.unmount() }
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

  it('shows real elapsed time and only reported cacheReadTokens for a validated isolated answer', async () => {
    const { client, pending } = fakeClient()
    let now = 1000
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const screen = await render(<Harness client={client} threadId="th-1"/>)
    try {
      expect(readForegroundAskCacheReadTokens({ isolated: true, threadId: 'th-1', text: '答', cacheReadTokens: 1234 }, 'th-1')).toBe(1234)
      expect(readForegroundAskCacheReadTokens({ isolated: true, threadId: 'th-1', text: '答', cacheReadTokens: 0 }, 'th-1')).toBe(0)
      expect(readForegroundAskCacheReadTokens({ isolated: true, threadId: 'th-2', text: '答', cacheReadTokens: 12 }, 'th-1')).toBeNull()
      expect(readForegroundAskCacheReadTokens({ isolated: true, threadId: 'th-1', text: '答', cacheReadTokens: null }, 'th-1')).toBeNull()
      expect(readForegroundAskCacheReadTokens({ isolated: true, threadId: 'th-1', text: '答', cacheReadTokens: 1.5 }, 'th-1')).toBeNull()
      expect(readForegroundAskCacheReadTokens({ isolated: false, threadId: 'th-1', text: '答', cacheReadTokens: 10 }, 'th-1')).toBeNull()

      await typeInto(askInput(screen.host), '耗时与缓存')
      await click(submitButton(screen.host))
      expect(screen.host.querySelector('[data-testid="foreground-ask-metrics"]')).toBeNull()
      now = 1240
      await resolve(pending[0]!, { isolated: true, threadId: 'th-1', text: '第一答', cacheReadTokens: 1234 })
      expect(screen.host.querySelector('[data-testid="foreground-ask-duration"]')?.textContent).toBe('实际耗时 240 毫秒')
      expect(screen.host.querySelector('[data-testid="foreground-ask-cache"]')?.textContent).toBe(subagentUsageText({ cacheReadTokens: 1234 }))
      expect(screen.host.textContent).not.toContain('%')

      await typeInto(askInput(screen.host), '旧服务无缓存字段')
      await click(submitButton(screen.host))
      now = 1300
      await resolve(pending[1]!, { isolated: true, threadId: 'th-1', text: '旧服务答' })
      expect(screen.host.querySelector('[data-testid="foreground-ask-duration"]')?.textContent).toBe('实际耗时 60 毫秒')
      expect(screen.host.querySelector('[data-testid="foreground-ask-cache"]')).toBeNull()
      expect(screen.host.textContent).not.toContain('缓存读取')

      await typeInto(askInput(screen.host), '错线程与坏缓存')
      await click(submitButton(screen.host))
      now = 1350
      await resolve(pending[2]!, { isolated: true, threadId: 'th-1', text: '坏缓存答', cacheReadTokens: -3 })
      expect(screen.host.querySelector('[data-testid="foreground-ask-duration"]')?.textContent).toBe('实际耗时 50 毫秒')
      expect(screen.host.querySelector('[data-testid="foreground-ask-cache"]')).toBeNull()
      expect(screen.host.textContent).not.toContain('缓存读取')

      await typeInto(askInput(screen.host), '错线程回答')
      await click(submitButton(screen.host))
      await resolve(pending[3]!, { isolated: true, threadId: 'th-2', text: '错线程答', cacheReadTokens: 9 })
      expect(answerOf(screen.host)).toBeNull()
      expect(screen.host.querySelector('[data-testid="foreground-ask-metrics"]')).toBeNull()
      expect(screen.host.textContent).not.toContain('错线程答')
    } finally {
      clock.mockRestore()
      await screen.unmount()
    }
  })

  it('ignores only the local wait, keeps the question, drops the late answer and never posts a stop or extra request', async () => {
    const { client, request, pending } = fakeClient()
    const screen = await render(<Harness client={client} threadId="th-1"/>)
    try {
      await typeInto(askInput(screen.host), '手动结束等待')
      await click(submitButton(screen.host))
      expect(pending).toHaveLength(1)
      const ignore = screen.host.querySelector<HTMLButtonElement>('[data-testid="foreground-ask-ignore"]') as HTMLButtonElement
      expect(ignore.textContent).toBe('不再等待')
      expect(ignore.title).toBe('只在本页忽略这次等待，不会停止后台任务或取消已发出的请求。')
      await click(ignore)
      expect(screen.host.querySelector('[data-testid="foreground-ask-ignore"]')).toBeNull()
      expect(screen.host.textContent).not.toContain('正在快问…')
      expect(askInput(screen.host).value).toBe('手动结束等待')
      expect(voice.props?.disabled).toBe(false)
      expect(request).toHaveBeenCalledTimes(1)
      expect(request.mock.calls.map(call => call[0])).not.toContain('chat.muse.fastloop.stop')
      await resolve(pending[0]!, { isolated: true, threadId: 'th-1', text: '迟到回答', cacheReadTokens: 5 })
      expect(answerOf(screen.host)).toBeNull()
      expect(screen.host.querySelector('[data-testid="foreground-ask-metrics"]')).toBeNull()
      expect(screen.host.textContent).not.toContain('迟到回答')

      await click(submitButton(screen.host))
      expect(pending).toHaveLength(2)
      expect(request).toHaveBeenCalledTimes(2)
      await resolve(pending[1]!, { isolated: true, threadId: 'th-1', text: '新回答' })
      expect(answerOf(screen.host)?.textContent).toBe('新回答')
    } finally {
      await screen.unmount()
    }
  })
})
