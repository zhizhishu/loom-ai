import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { PiModelProviderSettings } from '@contracts'
import type { ThreadClient } from './camp-client'
import {
  PI_PROVIDER_API_OPTIONS, PiModelProviderSection, piProviderApiChoices, piProviderBaseUrlPlaceholder, piProviderStatusText, savePiModelProvider
} from './PiModelProviderSection'

const snapshot: PiModelProviderSettings = {
  status: 'ready', providerId: 'loom', baseUrl: 'https://gateway.example/v1', api: 'openai-completions',
  modelIds: ['oct-model'], modelId: 'oct-model', apiKeyEnv: 'OCT_API_KEY', keyConfigured: true, keyLast4: '1234', keyRevision: 3
}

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
      baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: 'google-vertex', apiKey: 'sk-live-1234', keyRevision: 3
    })
    expect(calls[0]).toEqual(['pi.modelProvider.save', {
      baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: 'google-vertex', keyRevision: 3, apiKey: 'sk-live-1234'
    }])
  })

  it('saves the provider with its environment key and then revalidates Pi', async () => {
    const { calls, client } = requester()
    const saved = await savePiModelProvider(client, {
      baseUrl: ' https://gateway.example/v1 ', modelId: ' oct-model ', api: 'openai-completions', apiKey: ' sk-live-1234 ', keyRevision: 3
    })
    expect(saved).toEqual(snapshot)
    expect(calls).toEqual([
      ['pi.modelProvider.save', {
        baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: 'openai-completions',
        keyRevision: 3, apiKey: 'sk-live-1234'
      }],
      ['runtime.product.check', { runtimeKind: 'pi' }]
    ])
  })

  it('sends every selectable protocol string unchanged', async () => {
    for (const option of PI_PROVIDER_API_OPTIONS) {
      const { calls, client } = requester()
      await savePiModelProvider(client, {
        baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: option.value, apiKey: '', keyRevision: 3
      })
      expect(calls[0]).toEqual(['pi.modelProvider.save', {
        baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: option.value, keyRevision: 3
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
      baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: 'openai-completions', apiKey: '  ', keyRevision: 3
    })
    expect(calls[0]).toEqual(['pi.modelProvider.save', {
      baseUrl: 'https://gateway.example/v1', modelId: 'oct-model', api: 'openai-completions', keyRevision: 3
    }])
    const invalid = requester()
    await expect(savePiModelProvider(invalid.client, {
      baseUrl: ' ', modelId: 'oct-model', api: 'openai-completions', apiKey: 'sk-live-1234', keyRevision: 3
    })).rejects.toThrow('请填写网关地址。')
    await expect(savePiModelProvider(invalid.client, {
      baseUrl: 'https://gateway.example/v1', modelId: '', api: 'openai-completions', apiKey: '', keyRevision: 3
    })).rejects.toThrow('请填写模型 ID。')
    expect(invalid.calls).toEqual([])
  })
})
