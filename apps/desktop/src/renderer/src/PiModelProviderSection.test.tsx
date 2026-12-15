// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { PiModelProviderSettings } from '@contracts'
import { ThreadClientProvider, type ThreadClient } from './camp-client'
import {
  PI_PROVIDER_API_OPTIONS, PiModelProviderSection, piModelReasoningSupported,
  piProviderApiChoices, piProviderBaseUrlPlaceholder, piProviderStatusText, savePiModelProvider
} from './PiModelProviderSection'

// React 19 的 `act` 需要这个全局声明（与其它 happy-dom 测试同一做法）。
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// 静态形状测试不挂 Provider；`useThreadClient` 只需全局桥存在（服务端渲染不会发请求）。
;(window as unknown as { loom?: unknown }).loom = {}

const snapshot: PiModelProviderSettings = {
  status: 'ready', providerId: 'loom', baseUrl: 'https://gateway.example/v1', api: 'openai-completions',
  modelIds: ['oct-model'], modelId: 'oct-model', apiKeyEnv: 'OCT_API_KEY', keyConfigured: true, keyLast4: '1234', keyRevision: 3
}

/** The optional field the backend echoes once a model carries a stored flag. */
type StoredSettings = PiModelProviderSettings & { reasoning?: boolean }

function requester() {
  const calls: Array<[string, unknown]> = []
  const client = {
    request: async (method: string, params?: unknown) => {
      calls.push([method, params])
      return method === 'pi.modelProvider.save' ? snapshot : { ready: true, outcome: 'ready' }
    }
  } as unknown as Pick<ThreadClient, 'request'>
  return { calls, client }
}

function textInput(host: HTMLElement, label: string): HTMLInputElement {
  return host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
}

function switchButton(host: HTMLElement, label: string): HTMLButtonElement {
  return host.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${label}"]`)!
}

function setValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

async function mountSection(initial: StoredSettings) {
  const calls: Array<[string, unknown]> = []
  const client = {
    request: async (method: string, params?: unknown) => {
      calls.push([method, params])
      if (method === 'pi.modelProvider.get') return initial
      if (method === 'pi.modelProvider.save') {
        const { apiKey: _key, ...fields } = params as Partial<StoredSettings> & { apiKey?: string }
        return { ...initial, ...fields }
      }
      if (method === 'preferences.tasks.get') return { enabled: false, headsUpAfterSequence: 0, observedThroughChangeSequence: 0 }
      if (method === 'runtime.product.check') return { ready: true, outcome: 'ready' }
      throw new Error('Unexpected request: ' + method)
    }
  } as unknown as ThreadClient
  const host = document.createElement('div')
  document.body.append(host)
  const root: Root = createRoot(host)
  await act(async () => {
    root.render(<ThreadClientProvider client={client}><PiModelProviderSection disabled={false}/></ThreadClientProvider>)
  })
  // 让 get 的 .then / finally（加载完成）和 TaskCapability 的读取都落地。
  await act(async () => {})
  return { host, calls, unmount: () => { act(() => root.unmount()); host.remove() } }
}

describe('Pi provider settings form', () => {
  it('renders one protocol, gateway, model and key row with its own save action', () => {
    const markup = renderToStaticMarkup(<PiModelProviderSection disabled={false}/>)
    expect(markup).toContain('Pi 连接')
    expect(markup).toContain('aria-label="接口协议"')
    expect(markup).toContain('aria-label="网关地址"')
    expect(markup).toContain('placeholder="https://oct.agent-ai.vip/v1"')
    expect(markup).toContain('aria-label="模型 ID"')
    expect(markup).toContain('placeholder="deepseek-v4.1-flash"')
    expect(markup).toContain('aria-label="Key"')
    expect(markup).toContain('type="password"')
    expect(markup).toContain('aria-label="支持思考"')
    expect(markup).toContain('按模型名预选，打开后可在对话里调整思考深度')
    expect(markup.match(/role="switch"/g)).toHaveLength(2)
    expect(markup).not.toContain('type="checkbox"')
    expect(markup).toContain('保存连接')
    // Nothing renders a stored key back into the form.
    expect(markup).not.toMatch(/value="sk-/)
  })

  it('offers the five Pi protocols and selects Chat Completions by default', () => {
    const markup = renderToStaticMarkup(<PiModelProviderSection disabled={false}/>)
    expect(PI_PROVIDER_API_OPTIONS.map((option) => option.value)).toEqual([
      'openai-completions', 'openai-responses', 'openai-codex-responses', 'anthropic-messages', 'google-generative-ai'
    ])
    expect(PI_PROVIDER_API_OPTIONS.map((option) => option.label)).toEqual([
      'OpenAI 兼容（Chat Completions）', 'OpenAI Responses', 'OpenAI Codex（Responses）', 'Anthropic（Claude）', 'Google Gemini'
    ])
    for (const option of PI_PROVIDER_API_OPTIONS) {
      expect(markup).toContain(`value="${option.value}"`)
      expect(markup).toContain(option.shortLabel)
    }
    expect(markup).toContain('role="radiogroup"')
    expect(markup).toContain('type="radio"')
    expect(markup).toMatch(/<input class="pi-api-input"[^>]*value="openai-completions"[^>]*checked=""|<input class="pi-api-input"[^>]*checked=""[^>]*value="openai-completions"/)
    // Each protocol has its own common Base URL hint; changing the protocol never fills the field.
    expect(PI_PROVIDER_API_OPTIONS.map((option) => piProviderBaseUrlPlaceholder(option.value))).toEqual([
      'https://oct.agent-ai.vip/v1',
      'https://api.openai.com/v1',
      'https://api.openai.com/v1',
      'https://api.anthropic.com',
      'https://generativelanguage.googleapis.com/v1beta'
    ])
    expect(markup).toContain('pi-provider-secret-card')
    expect(markup).toContain('模型与密钥')
  })

  it('keeps a stored protocol the selector does not know instead of rewriting it', async () => {
    // A value Pi accepts but this form does not offer is shown exactly as stored and is not
    // selectable, so an explicit pick is the only way it ever changes.
    const known = PI_PROVIDER_API_OPTIONS.map((option) => ({ value: option.value, label: option.label, selectable: true }))
    expect(piProviderApiChoices('google-vertex')).toEqual([
      { value: 'google-vertex', label: 'google-vertex', selectable: false }, ...known
    ])
    expect(piProviderApiChoices('anthropic-messages')).toEqual(known)
    // Nothing is stored yet: only the five selectable protocols, never an empty row.
    expect(piProviderApiChoices('')).toEqual(known)

    // The save the form issues when only the Key changed sends the stored protocol back unchanged.
    const { calls, client } = requester()
    await savePiModelProvider(client, {
      baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: 'google-vertex', apiKey: 'sk-live-1234', keyRevision: 3, reasoning: false
    })
    expect(calls[0]).toEqual(['pi.modelProvider.save', {
      baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: 'google-vertex', keyRevision: 3, reasoning: false, apiKey: 'sk-live-1234'
    }])
  })

  it('saves the provider with its environment key, thinking flag and then revalidates Pi', async () => {
    const { calls, client } = requester()
    const saved = await savePiModelProvider(client, {
      baseUrl: ' https://gateway.example/v1 ', modelId: ' oct-model ', api: 'openai-completions', apiKey: ' sk-live-1234 ', keyRevision: 3,
      reasoning: true
    })
    expect(saved).toEqual(snapshot)
    expect(calls).toEqual([
      ['pi.modelProvider.save', {
        baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: 'openai-completions',
        keyRevision: 3, reasoning: true, apiKey: 'sk-live-1234'
      }],
      ['runtime.product.check', { runtimeKind: 'pi' }]
    ])
  })

  it('sends every selectable protocol string unchanged', async () => {
    for (const option of PI_PROVIDER_API_OPTIONS) {
      const { calls, client } = requester()
      await savePiModelProvider(client, {
        baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: option.value, apiKey: '', keyRevision: 3, reasoning: false
      })
      expect(calls[0]).toEqual(['pi.modelProvider.save', {
        baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: option.value, keyRevision: 3, reasoning: false
      }])
    }
  })

  it('distinguishes a read failure from a save failure', () => {
    expect(piProviderStatusText({ busy: null, errorSource: 'load', completed: false, dirty: false, saved: false })).toBe('读取失败')
    expect(piProviderStatusText({ busy: null, errorSource: 'save', completed: false, dirty: false, saved: true })).toBe('保存失败')
    expect(piProviderStatusText({ busy: null, errorSource: null, completed: false, dirty: false, saved: true })).toBe('配置已保存')
  })

  it('keeps the stored key when the key field is empty and refuses an incomplete form', async () => {
    const { calls, client } = requester()
    await savePiModelProvider(client, {
      baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: 'openai-completions', apiKey: '  ', keyRevision: 3, reasoning: false
    })
    expect(calls[0]).toEqual(['pi.modelProvider.save', {
      baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: 'openai-completions', keyRevision: 3, reasoning: false
    }])
    const invalid = requester()
    await expect(savePiModelProvider(invalid.client, {
      baseUrl: ' ', modelId: 'oct-model', api: 'openai-completions', apiKey: 'sk-live-1234', keyRevision: 3, reasoning: false
    })).rejects.toThrow('请填写网关地址')
    await expect(savePiModelProvider(invalid.client, {
      baseUrl: 'https://gateway.example/v1', modelId: '', api: 'openai-completions', apiKey: '', keyRevision: 3, reasoning: false
    })).rejects.toThrow('请填写模型 ID')
    expect(invalid.calls).toEqual([])
  })
})

describe('Pi 高级设置', () => {
  const advanced = {
    ...snapshot, contextWindow: 200_000, maxTokens: 40_000, compactionEnabled: true,
    compactionReserveTokens: 32_768, compactionKeepRecentTokens: 21_001
  }
  const button = (host: HTMLElement, label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label)!
  const disclosure = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('button[aria-label="高级设置（上下文与压缩）"]')!
  const open = (host: HTMLElement) => act(() => disclosure(host).click())

  it('默认收起，展开和仅改密钥不回写预览值或覆盖已关闭的自动压缩', async () => {
    const { host, calls, unmount } = await mountSection({ ...advanced, compactionEnabled: false })
    const trigger = disclosure(host)
    expect(trigger.textContent).toContain('自动压缩已关闭')
    expect(switchButton(host, '自动压缩').disabled).toBe(true)
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(textInput(host, '上下文窗口（tokens）').disabled).toBe(true)
    open(host)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(switchButton(host, '自动压缩').disabled).toBe(false)
    expect(switchButton(host, '自动压缩').getAttribute('aria-checked')).toBe('false')
    expect(host.textContent).toContain('已关闭自动压缩')
    expect(host.textContent).not.toContain('有未保存更改')
    act(() => setValue(textInput(host, 'Key'), 'fixture-key'))
    await act(async () => button(host, '保存连接').click())
    expect(calls.find(([method]) => method === 'pi.modelProvider.save')?.[1]).toEqual({
      baseUrl: snapshot.baseUrl, modelId: snapshot.modelId, api: snapshot.api,
      apiKey: 'fixture-key', reasoning: false, keyRevision: 3
    })
    unmount()
  })

  it('一键回填只改窗口和输出，按实际 token 数预览、保存并读回', async () => {
    const { host, calls, unmount } = await mountSection(advanced)
    open(host)
    for (const [label, window, output] of [['128K / 32K', 128000, 32768], ['200K / 64K', 200000, 65536], ['1M / 64K', 1000000, 65536]] as const) {
      act(() => button(host, label).click())
      const active = host.querySelectorAll('.pi-preset-group button[aria-pressed="true"]')
      expect(active).toHaveLength(1)
      expect(active[0].textContent).toBe(label)
      expect(disclosure(host).textContent).toContain(label)
      expect(textInput(host, '上下文窗口（tokens）').value).toBe(String(window))
      expect(textInput(host, '最大输出长度（tokens）').value).toBe(String(output))
    }
    expect(host.textContent).toContain('967,232 / 1,000,000（96.72%）')
    expect(host.textContent).toContain('21,001 tokens')
    act(() => setValue(textInput(host, '预留空间（tokens）'), '30001'))
    act(() => setValue(textInput(host, '保留近期对话（tokens）'), '15360'))
    expect(host.textContent).toContain('969,999 / 1,000,000')
    expect(host.textContent).toContain('有未保存更改')
    await act(async () => button(host, '保存连接').click())
    expect(calls.find(([method]) => method === 'pi.modelProvider.save')?.[1]).toMatchObject({
      contextWindow: 1_000_000, maxTokens: 65_536, compactionReserveTokens: 30_001, compactionKeepRecentTokens: 15_360
    })
    expect(textInput(host, '保留近期对话（tokens）').value).toBe('15360')
    expect(host.textContent).not.toContain('有未保存更改')
    unmount()
  })

  it('小窗口自动收窄默认值，不把越界输入或隐藏值发给后端', async () => {
    const { host, calls, unmount } = await mountSection(snapshot)
    open(host)
    const context = textInput(host, '上下文窗口（tokens）')
    const save = button(host, '保存连接')
    act(() => setValue(context, '4095'))
    expect(save.disabled).toBe(true)
    act(() => setValue(context, '4097'))
    expect(textInput(host, '最大输出长度（tokens）').value).toBe('4097')
    expect(textInput(host, '保留近期对话（tokens）').value).toBe('2048')
    expect(save.disabled).toBe(false)
    act(() => setValue(textInput(host, '最大输出长度（tokens）'), '256.5'))
    expect(save.disabled).toBe(true)
    act(() => setValue(textInput(host, '最大输出长度（tokens）'), '256'))
    act(() => setValue(textInput(host, '预留空间（tokens）'), '2049'))
    expect(save.disabled).toBe(true)
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('2,048')
    act(() => switchButton(host, '自动压缩').click())
    expect(save.disabled).toBe(false)
    await act(async () => save.click())
    const payload = calls.find(([method]) => method === 'pi.modelProvider.save')?.[1]
    expect(payload).toMatchObject({ contextWindow: 4097, maxTokens: 256, compactionEnabled: false })
    expect(payload).not.toHaveProperty('compactionReserveTokens')
    expect(switchButton(host, '自动压缩').getAttribute('aria-checked')).toBe('false')
    unmount()
  })
})

describe('Pi thinking flag: 模型名默认值与用户手动选择', () => {
  it('按模型名判断（与 Rust 的 model_id_suggests_reasoning 同一张表）', () => {
    expect(piModelReasoningSupported('deepseek-chat')).toBe(true)
    expect(piModelReasoningSupported('o3-mini')).toBe(true)
    expect(piModelReasoningSupported('gpt-4o-mini')).toBe(false)
    expect(piModelReasoningSupported('llama-3.1-8b')).toBe(false)
  })

  it('含关键词的大小写不敏感；r1/o1/o3/o4 只按 token 命中', () => {
    expect(piModelReasoningSupported('DeepSeek-V4')).toBe(true)
    expect(piModelReasoningSupported('my-QwQ-model')).toBe(true)
    expect(piModelReasoningSupported('gpt-5-codex')).toBe(true)
    expect(piModelReasoningSupported('claude-sonnet')).toBe(true)
    expect(piModelReasoningSupported('deepseek-r1:7b')).toBe(true)
    expect(piModelReasoningSupported('o1-preview')).toBe(true)
    expect(piModelReasoningSupported('o4')).toBe(true)
    expect(piModelReasoningSupported('foo-r10')).toBe(false)
    expect(piModelReasoningSupported('')).toBe(false)
  })

  it('没有已存旗标时按模型名默认；用户改过开关后换模型 ID 也保持用户选择，保存带上 reasoning', async () => {
    const view = await mountSection({ ...snapshot, modelId: 'deepseek-chat' })
    const toggle = switchButton(view.host, '支持思考')
    // 没有已存旗标：按模型名判断，deepseek-chat 默认打开。
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    const model = textInput(view.host, '模型 ID')
    act(() => setValue(model, 'llama-3.1-8b'))
    // 用户还没点过开关：默认值跟着模型名走。
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    act(() => toggle.click())
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    act(() => setValue(model, 'gpt-4o-mini'))
    // 用户手动改过：换模型 ID 不再覆盖用户选择。
    expect(toggle.getAttribute('aria-checked')).toBe('true')

    const save = [...view.host.querySelectorAll('button')].find((button) => button.textContent === '保存连接')!
    expect(save.disabled).toBe(false)
    await act(async () => { save.click() })
    const payload = view.calls.find(([method]) => method === 'pi.modelProvider.save')?.[1]
    expect(payload).toMatchObject({ modelId: 'gpt-4o-mini', reasoning: true })
    view.unmount()
  })

  it('存下的 true 让模型名不支持的模型也默认打开，手动关掉仍然算数', async () => {
    const view = await mountSection({ ...snapshot, modelId: 'gpt-4o-mini', reasoning: true })
    const toggle = switchButton(view.host, '支持思考')
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    act(() => toggle.click())
    // 手动选择优先于已存的 true。
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    view.unmount()
  })

  it('存下的 false 也是用户选择：deepseek 关掉后保持关闭，没有未保存改动', async () => {
    const off = await mountSection({ ...snapshot, modelId: 'deepseek-chat', reasoning: false })
    const toggle = switchButton(off.host, '支持思考')
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(off.host.textContent).not.toContain('有未保存更改')
    act(() => toggle.click())
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(off.host.textContent).toContain('有未保存更改')
    const save = [...off.host.querySelectorAll('button')].find((button) => button.textContent === '保存连接')!
    await act(async () => { save.click() })
    expect(off.calls.find(([method]) => method === 'pi.modelProvider.save')?.[1])
      .toMatchObject({ modelId: 'deepseek-chat', reasoning: true })
    off.unmount()
  })
})
