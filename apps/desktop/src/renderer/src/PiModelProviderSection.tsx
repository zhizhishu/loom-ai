import { useEffect, useId, useRef, useState } from 'react'
import type { PiModelProviderSettings } from '@contracts'
import { useThreadClient, type ThreadClient } from './camp-client'
import { readErrorMessage } from './error-message'
import { UiText, uiAttribute } from './interface-language'
import { Icon, type IconName } from './loom-native/icons'

export type PiModelProviderDraft = {
  baseUrl: string
  modelId: string
  /** Exact Pi protocol string written to models.json; a stored protocol is echoed back as it is. */
  api: string
  /** Empty keeps the key already stored in the shared runtime environment. */
  apiKey: string
  keyRevision: number
}

/** The five Pi `KnownApi` protocols this form can select; strings are Pi's own. */
export const PI_PROVIDER_API_OPTIONS = [
  {
    value: 'openai-completions', label: 'OpenAI 兼容（Chat Completions）', shortLabel: 'Chat', detail: 'OpenAI 兼容 · Chat Completions', icon: 'chat',
    baseUrlPlaceholder: 'https://oct.agent-ai.vip/v1', modelPlaceholder: 'deepseek-v4.1-flash'
  },
  {
    value: 'openai-responses', label: 'OpenAI Responses', shortLabel: 'Responses', detail: 'OpenAI Responses API', icon: 'sparkle',
    baseUrlPlaceholder: 'https://api.openai.com/v1', modelPlaceholder: 'gpt-5.2'
  },
  {
    value: 'openai-codex-responses', label: 'OpenAI Codex（Responses）', shortLabel: 'Codex', detail: 'OpenAI Codex · Responses', icon: 'command',
    baseUrlPlaceholder: 'https://api.openai.com/v1', modelPlaceholder: 'gpt-5-codex'
  },
  {
    value: 'anthropic-messages', label: 'Anthropic（Claude）', shortLabel: 'Claude', detail: 'Anthropic Claude · Messages', icon: 'bulb',
    baseUrlPlaceholder: 'https://api.anthropic.com', modelPlaceholder: 'claude-sonnet-4-5'
  },
  {
    value: 'google-generative-ai', label: 'Google Gemini', shortLabel: 'Gemini', detail: 'Google Gemini · Generative AI', icon: 'globe',
    baseUrlPlaceholder: 'https://generativelanguage.googleapis.com/v1beta', modelPlaceholder: 'gemini-3-pro'
  }
] as const satisfies readonly {
  value: string; label: string; shortLabel: string; detail: string; icon: IconName; baseUrlPlaceholder: string; modelPlaceholder: string
}[]

export type PiProviderApi = (typeof PI_PROVIDER_API_OPTIONS)[number]['value']
export const DEFAULT_PI_PROVIDER_API: PiProviderApi = 'openai-completions'

export function isPiProviderApi(value: string): value is PiProviderApi {
  return PI_PROVIDER_API_OPTIONS.some((option) => option.value === value)
}

/** One row of the protocol selector. `label` is the stored string itself for a foreign protocol. */
export type PiProviderApiChoice = { value: string; label: string; selectable: boolean }

/**
 * The selector's rows: the five selectable protocols, plus the protocol already stored when it is
 * not one of them. That row is shown exactly as stored and cannot be picked, so a save that only
 * changes the Key keeps the original protocol instead of silently rewriting it to the default;
 * only an explicit pick replaces it.
 */
export function piProviderApiChoices(api: string): PiProviderApiChoice[] {
  const choices: PiProviderApiChoice[] = PI_PROVIDER_API_OPTIONS.map((option) => ({ value: option.value, label: option.label, selectable: true }))
  if (api && !isPiProviderApi(api)) choices.unshift({ value: api, label: api, selectable: false })
  return choices
}

export function piProviderBaseUrlPlaceholder(api: string): string {
  return PI_PROVIDER_API_OPTIONS.find((option) => option.value === api)?.baseUrlPlaceholder
    ?? PI_PROVIDER_API_OPTIONS[0].baseUrlPlaceholder
}

export function piProviderModelPlaceholder(api: string): string {
  return PI_PROVIDER_API_OPTIONS.find((option) => option.value === api)?.modelPlaceholder
    ?? PI_PROVIDER_API_OPTIONS[0].modelPlaceholder
}

export function piProviderStatusText({ busy, errorSource, completed, dirty, saved }: {
  busy: 'load' | 'save' | null; errorSource: 'load' | 'save' | null; completed: boolean; dirty: boolean; saved: boolean
}): string {
  return busy === 'load' ? uiAttribute('正在读取…')
    : busy === 'save' ? uiAttribute('正在保存…')
      : errorSource === 'load' ? uiAttribute('读取失败')
        : errorSource === 'save' ? uiAttribute('保存失败')
          : completed ? uiAttribute('已保存，下次运行使用')
            : dirty ? uiAttribute('有未保存更改')
              : saved ? uiAttribute('配置已保存') : ''
}

/**
 * Saves the one Pi provider section with its shared environment key, then asks the existing
 * runtime check to revalidate Pi. The key never comes back: only its name and last four
 * characters are read, so this form cannot show or re-send a stored key.
 */
export async function savePiModelProvider(client: Pick<ThreadClient, 'request'>, draft: PiModelProviderDraft): Promise<PiModelProviderSettings> {
  const baseUrl = draft.baseUrl.trim(), modelId = draft.modelId.trim(), apiKey = draft.apiKey.trim()
  if (!baseUrl) throw new Error(uiAttribute('请填写网关地址。'))
  if (!modelId) throw new Error(uiAttribute('请填写模型 ID。'))
  const saved = await client.request<PiModelProviderSettings>('pi.modelProvider.save', {
    baseUrl, modelId, api: draft.api, keyRevision: draft.keyRevision, ...(apiKey ? { apiKey } : {})
  })
  await client.request('runtime.product.check', { runtimeKind: 'pi' })
  return saved
}

export function PiModelProviderSection({ disabled }: { disabled: boolean }): React.JSX.Element {
  const client = useThreadClient()
  const id = useId()
  const [saved, setSaved] = useState<PiModelProviderSettings | null>(null)
  const [baseUrl, setBaseUrl] = useState(''), [modelId, setModelId] = useState(''), [api, setApi] = useState<string>(DEFAULT_PI_PROVIDER_API), [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState<'load' | 'save' | null>('load')
  const [errorState, setErrorState] = useState<{ message: string; source: 'load' | 'save' } | null>(null)
  const error = errorState?.message ?? null
  const [completed, setCompleted] = useState(false)
  const sequence = useRef(0)
  const state = useRef({ saved, baseUrl, modelId, api, apiKey, busy })
  state.current = { saved, baseUrl, modelId, api, apiKey, busy }
  const accept = (next: PiModelProviderSettings): void => {
    // A stored protocol the selector does not know is kept verbatim; only a truly absent one
    // falls back to the default, so a Key-only save never rewrites the protocol.
    setSaved(next); setBaseUrl(next.baseUrl); setModelId(next.modelId); setApi(next.api || DEFAULT_PI_PROVIDER_API); setApiKey(''); setErrorState(null)
  }

  useEffect(() => {
    let active = true
    const request = ++sequence.current
    setBusy('load'); setErrorState(null)
    void client.request<PiModelProviderSettings>('pi.modelProvider.get', {}).then((next) => {
      if (active && sequence.current === request) accept(next)
    }).catch((nextError) => {
      if (active && sequence.current === request) setErrorState({ message: readErrorMessage(nextError), source: 'load' })
    }).finally(() => {
      if (active && sequence.current === request) setBusy(null)
    })
    return () => { active = false }
  }, [client])

  const save = async (): Promise<void> => {
    const current = state.current
    if (current.busy || !current.saved) return
    const request = ++sequence.current
    setBusy('save'); setCompleted(false); setErrorState(null)
    try {
      const next = await savePiModelProvider(client, {
        baseUrl: current.baseUrl, modelId: current.modelId, api: current.api, apiKey: current.apiKey, keyRevision: current.saved.keyRevision
      })
      if (sequence.current === request) { accept(next); setCompleted(true) }
    } catch (nextError) {
      if (sequence.current === request) setErrorState({ message: readErrorMessage(nextError), source: 'save' })
    } finally {
      if (sequence.current === request) setBusy(null)
    }
  }

  const locked = disabled || busy !== null
  const dirty = saved !== null && (
    baseUrl !== saved.baseUrl || modelId !== saved.modelId || api !== (saved.api || DEFAULT_PI_PROVIDER_API) || apiKey.trim() !== ''
  )
  const hint = saved?.keyConfigured
    ? saved.keyLast4 ? uiAttribute('已保存 Key（末尾 {0}）；留空表示不修改。', saved.keyLast4) : uiAttribute('已保存 Key；留空表示不修改。')
    : uiAttribute('Key 只以环境变量引用写入 models.json，明文保存在本机加密存储中。')
  const statusText = piProviderStatusText({ busy, errorSource: errorState?.source ?? null, completed, dirty, saved: saved !== null })
  const statusTone = error ? 'is-error' : busy === 'save' || dirty ? 'is-dirty' : completed || saved ? 'is-ok' : ''
  const radioName = `${id}-api`
  return <section className="runtime-startup-section pi-provider-panel" aria-labelledby={`${id}-title`}>
    <header className="pi-provider-heading">
      <div>
        <span className="pi-provider-kicker"><UiText zh={"Pi 连接"}/></span>
        <p id={`${id}-title`}><UiText zh={"选择协议、模型和密钥；保存后从下次 Pi 运行开始使用。"}/></p>
      </div>
      <span role="status" className={`pi-provider-status ${statusTone}`}>{statusText}</span>
    </header>

    <div className="pi-provider-group" role="radiogroup" aria-label={uiAttribute('接口协议')}>
      {piProviderApiChoices(api).map((choice) => {
        const option = PI_PROVIDER_API_OPTIONS.find((item) => item.value === choice.value)
        const label = option?.shortLabel ?? choice.label
        const detail = option?.detail ?? uiAttribute('{0}（当前配置，保持原样）', choice.label)
        return <label className={`pi-api-option${choice.value === api ? ' is-selected' : ''}${choice.selectable ? '' : ' is-locked'}`} key={choice.value}>
          <input className="pi-api-input" type="radio" name={radioName} value={choice.value} checked={choice.value === api}
            disabled={locked || !choice.selectable} aria-label={option ? `${label} · ${detail}` : uiAttribute('{0}（当前配置，保持原样）', choice.label)}
            onChange={() => { if (!choice.selectable) return; setCompleted(false); setApi(choice.value) }}/>
          <span className="pi-api-card">
            <span className="pi-api-icon"><Icon name={option?.icon ?? 'globe'} size={17}/></span>
            <span className="pi-api-copy"><strong>{label}</strong></span>
          </span>
        </label>
      })}
    </div>

    <label className="pi-provider-field" htmlFor={`${id}-base-url`}>
      <span><UiText zh={"网关地址"}/></span>
      <input id={`${id}-base-url`} value={baseUrl} disabled={locked} spellCheck={false} autoComplete="off"
        aria-label={uiAttribute('网关地址')} placeholder={piProviderBaseUrlPlaceholder(api)} aria-describedby={`${id}-base-url-hint`}
        onChange={(event) => { setCompleted(false); setBaseUrl(event.target.value) }}/>
      <small id={`${id}-base-url-hint`}><UiText zh={"按所选协议填写服务基础地址；示例只作格式提示，不会自动填入。"}/></small>
    </label>

    <div className="pi-provider-secret-card">
      <header><strong><UiText zh={"模型与密钥"}/></strong><span>{saved?.apiKeyEnv ?? ''}</span></header>
      <div className="pi-provider-secret-grid">
        <label className="pi-provider-field" htmlFor={`${id}-model`}>
          <span><UiText zh={"模型 ID"}/></span>
          <input id={`${id}-model`} value={modelId} disabled={locked} spellCheck={false} autoComplete="off"
            aria-label={uiAttribute('模型 ID')} placeholder={piProviderModelPlaceholder(api)}
            onChange={(event) => { setCompleted(false); setModelId(event.target.value) }}/>
        </label>
        <label className="pi-provider-field" htmlFor={`${id}-key`}>
          <span><UiText zh={"Key"}/></span>
          <input id={`${id}-key`} type="password" value={apiKey} disabled={locked} spellCheck={false} autoComplete="off"
            aria-label={uiAttribute('Key')} placeholder={saved?.keyConfigured ? uiAttribute('输入新 Key 以替换') : uiAttribute('粘贴服务 Key')} aria-describedby={`${id}-key-hint`}
            onChange={(event) => { setCompleted(false); setApiKey(event.target.value) }}/>
        </label>
      </div>
      <p id={`${id}-key-hint`} className="pi-provider-key-hint">{hint}</p>
    </div>

    <footer className="pi-provider-footer">
      <span className={`pi-provider-footer-state ${statusTone}`}>{statusText}</span>
      <button className="quiet-button pi-provider-save" type="button" disabled={locked || !saved} onClick={() => void save()}>
        {busy === 'save' ? uiAttribute('正在保存…') : uiAttribute('保存连接')}
      </button>
    </footer>
    {error && <p className="inline-error" role="alert">{error}</p>}
  </section>
}
