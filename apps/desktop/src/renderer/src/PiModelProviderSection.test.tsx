// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { PiModelProviderSettings } from '@contracts'
import { ThreadClientProvider, type ThreadClient } from './camp-client'
import {
  PI_PROVIDER_API_OPTIONS, PiModelProviderSection, piCompactionPercentBounds, piCompactionReserveForPercent,
  piCompactionSliderValue, piCompactionTriggerPercent, piModelIdSuggestions, piModelReasoningSupported,
  piModelSuggestedLimits, piProviderApiChoices, piProviderBaseUrlPlaceholder, piProviderStatusText, savePiModelProvider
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
  const multiModel = {
    ...snapshot, modelId: 'deepseek-v4.1-flash', modelIds: ['deepseek-v4.1-flash', 'claude-saved-4096'],
    modelLimits: [
      { id: 'deepseek-v4.1-flash', contextWindow: 1_000_000, maxTokens: 65_536 },
      { id: 'claude-saved-4096', contextWindow: 4096, maxTokens: 2048, reasoning: false, api: 'openai-completions' }
    ],
    contextWindow: 1_000_000, maxTokens: 65_536, compactionEnabled: true,
    compactionReserveTokens: 32_768, compactionKeepRecentTokens: 20_000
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

  it('按模型给窗口/输出建议：modelLimits 与已保存值优先，其次 PiLimits::resolve 规则', () => {
    expect(piModelSuggestedLimits(null, 'deepseek-v4.1-flash')).toEqual({ contextWindow: 1_000_000, maxTokens: 65_536 })
    expect(piModelSuggestedLimits(null, 'gemini-3-pro')).toEqual({ contextWindow: 1_000_000, maxTokens: 65_536 })
    expect(piModelSuggestedLimits(null, 'claude-sonnet-4-5')).toEqual({ contextWindow: 200_000, maxTokens: 65_536 })
    expect(piModelSuggestedLimits(null, 'oct-model')).toEqual({ contextWindow: 128_000, maxTokens: 32_768 })
    const saved = { ...snapshot, modelId: 'oct-model', contextWindow: 300_000, maxTokens: 50_000 }
    // 已保存模型用保存值，即使模型名本来对应别的预设。
    expect(piModelSuggestedLimits(saved, ' oct-model ')).toEqual({ contextWindow: 300_000, maxTokens: 50_000 })
    // 非当前已存模型的真实窗口/输出来自 modelLimits，优先于 claude 名称预设（200K/64K）。
    const withLimits = {
      ...snapshot, modelId: 'deepseek-v4.1-flash', modelIds: ['deepseek-v4.1-flash', 'claude-saved-4096'],
      modelLimits: [
        { id: 'deepseek-v4.1-flash', contextWindow: 1_000_000, maxTokens: 65_536 },
        { id: 'claude-saved-4096', contextWindow: 4096, maxTokens: 2048, reasoning: false }
      ]
    }
    expect(piModelSuggestedLimits(withLimits, 'claude-saved-4096')).toEqual({ contextWindow: 4096, maxTokens: 2048 })
    expect(piModelSuggestedLimits(withLimits, 'claude-sonnet-4-5')).toEqual({ contextWindow: 200_000, maxTokens: 65_536 })
  })

  it('模型 ID 只补全已存模型和本协议明确型号，自由输入不变', async () => {
    const initial = {
      ...snapshot, modelIds: ['oct-model', 'oct-model-2'],
      modelLimits: [{ id: 'claude-saved-4096', contextWindow: 4096, maxTokens: 2048 }]
    }
    const ids = piModelIdSuggestions(initial, 'openai-completions')
    expect(ids).toEqual(['oct-model', 'oct-model-2', 'claude-saved-4096', 'deepseek-v4.1-flash'])
    // 真实反例：Chat Completions 不提示其它协议的占位型号。
    expect(ids).not.toContain('gpt-5.2')
    expect(ids).not.toContain('gpt-5-codex')
    expect(ids).not.toContain('claude-sonnet-4-5')
    expect(ids).not.toContain('gemini-3-pro')
    const anthropic = piModelIdSuggestions(initial, 'anthropic-messages')
    expect(anthropic).toContain('claude-sonnet-4-5')
    expect(anthropic).not.toContain('deepseek-v4.1-flash')
    expect(anthropic).not.toContain('gpt-5.2')
    // 未识别的协议只保留已保存模型。
    expect(piModelIdSuggestions(initial, 'google-vertex')).toEqual(['oct-model', 'oct-model-2', 'claude-saved-4096'])
    const { host, unmount } = await mountSection(initial)
    const model = textInput(host, '模型 ID')
    const list = host.querySelector('datalist')!
    expect(model.getAttribute('list')).toBe(list.id)
    expect([...list.querySelectorAll('option')].map(option => option.value)).toEqual(piModelIdSuggestions(initial, snapshot.api))
    act(() => setValue(model, 'my-private-model'))
    expect(model.value).toBe('my-private-model')
    unmount()
  })

  it('压缩触发比例滑杆的上下界由现有预留契约推导', () => {
    expect(piCompactionPercentBounds(1_000_000)).toEqual({ min: 50, max: 99.8, step: 0.1 })
    expect(piCompactionPercentBounds(200_000)).toEqual({ min: 50, max: 99.4, step: 0.1 })
    expect(piCompactionPercentBounds(128_000)).toEqual({ min: 50, max: 99.2, step: 0.1 })
    expect(piCompactionPercentBounds(4096)).toEqual({ min: 50, max: 75, step: 0.1 })
    expect(piCompactionPercentBounds(4097)).toEqual({ min: 50.1, max: 75, step: 0.1 })
    expect(piCompactionReserveForPercent(1_000_000, 80)).toBe(200_000)
    expect(piCompactionReserveForPercent(4096, 75)).toBe(1024)
    expect(piCompactionReserveForPercent(4096, 50)).toBe(2048)
    // 越界百分比夹回契约范围。
    expect(piCompactionReserveForPercent(4096, 99)).toBe(1024)
    expect(piCompactionReserveForPercent(4096, 10)).toBe(2048)
    for (const window of [4096, 4097, 128_000, 200_000, 1_000_000, 2_000_000]) {
      const { min, max } = piCompactionPercentBounds(window)
      const half = Math.floor(window / 2)
      for (const percent of [min, min + 0.1, (min + max) / 2, max - 0.1, max]) {
        const reserve = piCompactionReserveForPercent(window, percent)
        expect(Number.isInteger(reserve)).toBe(true)
        expect(reserve).toBeGreaterThanOrEqual(1024)
        expect(reserve).toBeLessThanOrEqual(half)
      }
      expect(piCompactionSliderValue(window, half)).toBe(min)
      expect(piCompactionSliderValue(window, 1024)).toBe(max)
      expect(piCompactionSliderValue(window, 16_384)).toBeGreaterThanOrEqual(min)
      expect(piCompactionSliderValue(window, 16_384)).toBeLessThanOrEqual(max)
    }
    expect(piCompactionTriggerPercent(1_000_000, 200_000)).toBe(80)
    expect(piCompactionTriggerPercent(1_000_000, Number.NaN)).toBeNull()
  })

  it('拖动压缩触发比例滑杆联动预留 tokens 与预览，缩放上下文时比例跟随', async () => {
    const { host, calls, unmount } = await mountSection(advanced)
    const slider = host.querySelector<HTMLInputElement>('input[type="range"][aria-label="压缩触发比例"]')!
    expect(slider).toBeTruthy()
    expect(slider.disabled).toBe(true)
    open(host)
    expect(slider.disabled).toBe(false)
    expect(slider.min).toBe('50')
    expect(slider.max).toBe('99.4')
    expect(slider.getAttribute('aria-valuetext')).toContain('83.62%')
    expect(slider.getAttribute('aria-valuetext')).toContain('32,768 tokens')
    expect(host.textContent).toContain('167,232 / 200,000（83.62%）')
    act(() => setValue(slider, '80'))
    expect(textInput(host, '预留空间（tokens）').value).toBe('40000')
    expect(slider.getAttribute('aria-valuetext')).toContain('80.00%')
    expect(host.textContent).toContain('160,000 / 200,000（80.00%）')
    // 用户拖过比例后缩放上下文：预留按同一比例跟随。
    act(() => button(host, '1M / 64K').click())
    expect(textInput(host, '上下文窗口（tokens）').value).toBe('1000000')
    expect(textInput(host, '预留空间（tokens）').value).toBe('200000')
    expect(host.textContent).toContain('800,000 / 1,000,000（80.00%）')
    // 精确改预留 tokens 后回到绝对 token 语义，缩放上下文不再改它。
    act(() => setValue(textInput(host, '预留空间（tokens）'), '30000'))
    act(() => setValue(textInput(host, '上下文窗口（tokens）'), '500000'))
    expect(textInput(host, '预留空间（tokens）').value).toBe('30000')
    expect(host.textContent).toContain('470,000 / 500,000（94.00%）')
    expect(button(host, '保存连接').disabled).toBe(false)
    await act(async () => button(host, '保存连接').click())
    const payload = calls.find(([method]) => method === 'pi.modelProvider.save')?.[1]
    expect(payload).toMatchObject({ contextWindow: 500_000, maxTokens: 65_536, compactionReserveTokens: 30_000 })
    expect(payload).not.toHaveProperty('compactionKeepRecentTokens')
    unmount()
  })

  it('未拖滑杆时保存不会因四舍五入重写预留或保留值', async () => {
    const { host, calls, unmount } = await mountSection(advanced)
    open(host)
    const slider = host.querySelector<HTMLInputElement>('input[type="range"]')!
    expect(slider.getAttribute('aria-valuetext')).toContain('32,768 tokens')
    // 只改窗口/输出预设，不碰压缩：已保存的 32768 / 21001 原样保留，不发给后端。
    act(() => button(host, '1M / 64K').click())
    await act(async () => button(host, '保存连接').click())
    const payload = calls.find(([method]) => method === 'pi.modelProvider.save')?.[1] as Record<string, unknown>
    expect(payload).toMatchObject({ contextWindow: 1_000_000, maxTokens: 65_536 })
    expect(payload).not.toHaveProperty('compactionReserveTokens')
    expect(payload).not.toHaveProperty('compactionKeepRecentTokens')
    expect(payload).not.toHaveProperty('compactionEnabled')
    unmount()
  })

  it('一键恢复当前模型建议值，收起面板不提交', async () => {
    const saved = { ...advanced, contextWindow: 300_000, maxTokens: 50_000 }
    const { host, calls, unmount } = await mountSection(saved)
    open(host)
    const restore = [...host.querySelectorAll('button')].find(item => item.getAttribute('aria-label') === '恢复当前模型建议值')!
    expect(restore.textContent).toBe('恢复当前模型建议值')
    expect(restore.disabled).toBe(true)
    act(() => button(host, '128K / 32K').click())
    expect(textInput(host, '上下文窗口（tokens）').value).toBe('128000')
    expect(restore.disabled).toBe(false)
    act(() => restore.click())
    expect(textInput(host, '上下文窗口（tokens）').value).toBe('300000')
    expect(textInput(host, '最大输出长度（tokens）').value).toBe('50000')
    expect(restore.disabled).toBe(true)
    expect(host.textContent).not.toContain('有未保存更改')
    // 换成未保存模型 ID 后，恢复的是该模型按 PiLimits::resolve 推出的建议值。
    act(() => setValue(textInput(host, '模型 ID'), 'claude-sonnet-4-5'))
    expect(textInput(host, '上下文窗口（tokens）').value).toBe('200000')
    expect(textInput(host, '最大输出长度（tokens）').value).toBe('65536')
    expect(restore.disabled).toBe(true)
    act(() => setValue(textInput(host, '上下文窗口（tokens）'), '150000'))
    expect(restore.disabled).toBe(false)
    act(() => restore.click())
    expect(textInput(host, '上下文窗口（tokens）').value).toBe('200000')
    expect(restore.disabled).toBe(true)
    // 收起高级设置不提交。
    act(() => disclosure(host).click())
    expect(disclosure(host).getAttribute('aria-expanded')).toBe('false')
    expect(calls.some(([method]) => method === 'pi.modelProvider.save')).toBe(false)
    unmount()
  })

  it('关闭自动压缩不提交滑杆或隐藏的压缩值', async () => {
    const { host, calls, unmount } = await mountSection(advanced)
    open(host)
    const slider = host.querySelector<HTMLInputElement>('input[type="range"]')!
    act(() => setValue(slider, '80'))
    expect(textInput(host, '预留空间（tokens）').value).toBe('40000')
    act(() => switchButton(host, '自动压缩').click())
    expect(host.querySelector('input[type="range"]')).toBeNull()
    await act(async () => button(host, '保存连接').click())
    const payload = calls.find(([method]) => method === 'pi.modelProvider.save')?.[1] as Record<string, unknown>
    expect(payload).toMatchObject({ compactionEnabled: false })
    expect(payload).not.toHaveProperty('compactionReserveTokens')
    expect(payload).not.toHaveProperty('compactionKeepRecentTokens')
    unmount()
  })

  it('1M 拖 80% 切到已存 4096 模型按真实窗口夹预留，切回不丢该模型配置', async () => {
    const { host, calls, unmount } = await mountSection(multiModel)
    open(host)
    // A：精确改上下文/输出并拖到 80%。
    act(() => setValue(textInput(host, '上下文窗口（tokens）'), '1100000'))
    act(() => setValue(textInput(host, '最大输出长度（tokens）'), '70000'))
    const slider = host.querySelector<HTMLInputElement>('input[type="range"]')!
    act(() => setValue(slider, '80'))
    expect(textInput(host, '预留空间（tokens）').value).toBe('220000')
    expect(host.textContent).toContain('880,000 / 1,100,000（80.00%）')
    // 切到已存 4096 模型：用 B 真实窗口/输出，80% 夹到合法预留 1024，不能写 200000。
    act(() => setValue(textInput(host, '模型 ID'), 'claude-saved-4096'))
    expect(textInput(host, '上下文窗口（tokens）').value).toBe('4096')
    expect(textInput(host, '最大输出长度（tokens）').value).toBe('2048')
    expect(textInput(host, '预留空间（tokens）').value).toBe('1024')
    expect(slider.max).toBe('75')
    expect(host.textContent).toContain('3,072 / 4,096（75.00%）')
    // 切回 A：上下文/输出/80% 都保留。
    act(() => setValue(textInput(host, '模型 ID'), 'deepseek-v4.1-flash'))
    expect(textInput(host, '上下文窗口（tokens）').value).toBe('1100000')
    expect(textInput(host, '最大输出长度（tokens）').value).toBe('70000')
    expect(textInput(host, '预留空间（tokens）').value).toBe('220000')
    expect(host.textContent).toContain('880,000 / 1,100,000（80.00%）')
    // A 精确改预留后，切到 B 不被 A 的 30000 污染；切回 A 恢复 30000。
    act(() => setValue(textInput(host, '预留空间（tokens）'), '30000'))
    act(() => setValue(textInput(host, '模型 ID'), 'claude-saved-4096'))
    expect(textInput(host, '预留空间（tokens）').value).toBe('1024')
    act(() => setValue(textInput(host, '模型 ID'), 'deepseek-v4.1-flash'))
    expect(textInput(host, '预留空间（tokens）').value).toBe('30000')
    // 再切回 B 保存：只提交 B 的合法预留 1024，不写 A 的值，也不回写 B 的窗口/输出。
    act(() => setValue(textInput(host, '模型 ID'), 'claude-saved-4096'))
    await act(async () => button(host, '保存连接').click())
    const payload = calls.find(([method]) => method === 'pi.modelProvider.save')?.[1] as Record<string, unknown>
    expect(payload).toMatchObject({ modelId: 'claude-saved-4096', reasoning: false, compactionReserveTokens: 1024 })
    expect(payload).not.toHaveProperty('contextWindow')
    expect(payload).not.toHaveProperty('maxTokens')
    expect(payload).not.toHaveProperty('compactionKeepRecentTokens')
    // 保存 B 只清 B 的草稿；切回 A 仍保留 A 未提交的精确编辑，再切 B 读回已保存值。
    act(() => setValue(textInput(host, '模型 ID'), 'deepseek-v4.1-flash'))
    expect(textInput(host, '上下文窗口（tokens）').value).toBe('1100000')
    expect(textInput(host, '最大输出长度（tokens）').value).toBe('70000')
    expect(textInput(host, '预留空间（tokens）').value).toBe('30000')
    act(() => setValue(textInput(host, '模型 ID'), 'claude-saved-4096'))
    expect(textInput(host, '上下文窗口（tokens）').value).toBe('4096')
    expect(textInput(host, '预留空间（tokens）').value).toBe('1024')
    unmount()
  })

  it('80% 拖动后保存提交真实预留 tokens 而非百分比，未改模型字段不回写', async () => {
    const { host, calls, unmount } = await mountSection(multiModel)
    open(host)
    const labels = [...host.querySelectorAll('.pi-provider-field input')].map(input => input.getAttribute('aria-label'))
    expect(labels.indexOf('压缩触发比例')).toBeGreaterThan(-1)
    expect(labels.indexOf('压缩触发比例')).toBeLessThan(labels.indexOf('预留空间（tokens）'))
    const slider = host.querySelector<HTMLInputElement>('input[type="range"]')!
    act(() => setValue(slider, '80'))
    expect(textInput(host, '预留空间（tokens）').value).toBe('200000')
    expect(host.textContent).toContain('800,000 / 1,000,000（80.00%）')
    await act(async () => button(host, '保存连接').click())
    const payload = calls.find(([method]) => method === 'pi.modelProvider.save')?.[1] as Record<string, unknown>
    expect(payload).toMatchObject({ modelId: 'deepseek-v4.1-flash', compactionReserveTokens: 200_000 })
    expect(payload).not.toHaveProperty('reservePercent')
    expect(payload).not.toHaveProperty('contextWindow')
    expect(payload).not.toHaveProperty('maxTokens')
    unmount()
  })

  it('切到已存模型未动字段不写回，声明推理能力优先于名称判断', async () => {
    const { host, calls, unmount } = await mountSection(multiModel)
    open(host)
    // A 手动把思考开关切到 true，切到已声明 reasoning:false 的 B 仍以声明为准。
    act(() => switchButton(host, '支持思考').click())
    act(() => switchButton(host, '支持思考').click())
    expect(switchButton(host, '支持思考').getAttribute('aria-checked')).toBe('true')
    act(() => setValue(textInput(host, '模型 ID'), 'claude-saved-4096'))
    expect(textInput(host, '上下文窗口（tokens）').value).toBe('4096')
    expect(textInput(host, '最大输出长度（tokens）').value).toBe('2048')
    expect(textInput(host, '预留空间（tokens）').value).toBe('2048')
    // 名称是 claude（按名会默认支持思考），但 modelLimits 声明 false，优先声明值。
    expect(switchButton(host, '支持思考').getAttribute('aria-checked')).toBe('false')
    await act(async () => button(host, '保存连接').click())
    const payload = calls.find(([method]) => method === 'pi.modelProvider.save')?.[1] as Record<string, unknown>
    expect(payload).toMatchObject({ modelId: 'claude-saved-4096', reasoning: false, api: 'openai-completions' })
    expect(payload).not.toHaveProperty('contextWindow')
    expect(payload).not.toHaveProperty('maxTokens')
    expect(payload).not.toHaveProperty('compactionEnabled')
    expect(payload).not.toHaveProperty('compactionReserveTokens')
    expect(payload).not.toHaveProperty('compactionKeepRecentTokens')
    unmount()
  })

  it('旧快照只给已存 ID 时不把当前模型的协议写给另一个模型', async () => {
    const { host, calls, unmount } = await mountSection({ ...snapshot, modelIds: ['oct-model', 'legacy-b'] })
    act(() => setValue(textInput(host, '模型 ID'), 'legacy-b'))
    expect(host.querySelector('.pi-api-input:checked')).toBeNull()
    await act(async () => button(host, '保存连接').click())
    const payload = calls.find(([method]) => method === 'pi.modelProvider.save')?.[1]
    expect(payload).toMatchObject({ modelId: 'legacy-b' })
    expect(payload).not.toHaveProperty('api')
    unmount()
  })

  it('切到已存模型恢复其协议与建议思考值，不继承 A 的手动选择', async () => {
    const apiSnapshot = {
      ...snapshot, modelId: 'deepseek-v4.1-flash', api: 'openai-completions', reasoning: true,
      modelIds: ['deepseek-v4.1-flash', 'claude-saved-4096'],
      modelLimits: [
        { id: 'deepseek-v4.1-flash', contextWindow: 1_000_000, maxTokens: 65_536, api: 'openai-completions' },
        { id: 'claude-saved-4096', contextWindow: 4096, maxTokens: 2048, api: 'anthropic-messages' }
      ],
      contextWindow: 1_000_000, maxTokens: 65_536, compactionEnabled: true,
      compactionReserveTokens: 32_768, compactionKeepRecentTokens: 20_000
    }
    const { host, calls, unmount } = await mountSection(apiSnapshot)
    open(host)
    const radio = (value: string) => host.querySelector<HTMLInputElement>(`input[type="radio"][value="${value}"]`)!
    // A 手动关掉思考；切到无 flag 的已存 B 仍按 B 的建议 true，且协议恢复为 B 自己的 Anthropic。
    act(() => switchButton(host, '支持思考').click())
    expect(switchButton(host, '支持思考').getAttribute('aria-checked')).toBe('false')
    act(() => setValue(textInput(host, '模型 ID'), 'claude-saved-4096'))
    expect(switchButton(host, '支持思考').getAttribute('aria-checked')).toBe('true')
    expect(radio('anthropic-messages').checked).toBe(true)
    // 用户明确改协议可覆盖；切回 A 看到 A 原协议与手动思考编辑，再切 B 保留 B 的覆盖。
    act(() => radio('openai-responses').click())
    expect(radio('openai-responses').checked).toBe(true)
    act(() => setValue(textInput(host, '模型 ID'), 'deepseek-v4.1-flash'))
    expect(radio('openai-completions').checked).toBe(true)
    expect(switchButton(host, '支持思考').getAttribute('aria-checked')).toBe('false')
    act(() => setValue(textInput(host, '模型 ID'), 'claude-saved-4096'))
    expect(radio('openai-responses').checked).toBe(true)
    const saves = () => calls.filter(([method]) => method === 'pi.modelProvider.save')
    await act(async () => button(host, '保存连接').click())
    expect(saves()[0]?.[1]).toMatchObject({ modelId: 'claude-saved-4096', api: 'openai-responses', reasoning: true })
    // 自由输入新型号保留当前选择的协议，不强制切回模型默认。
    act(() => setValue(textInput(host, '模型 ID'), 'my-private-model'))
    expect(radio('openai-responses').checked).toBe(true)
    await act(async () => button(host, '保存连接').click())
    expect(saves()[1]?.[1]).toMatchObject({ modelId: 'my-private-model', api: 'openai-responses', reasoning: false })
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
