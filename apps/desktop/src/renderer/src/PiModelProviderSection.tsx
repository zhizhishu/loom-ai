import { useEffect, useId, useRef, useState } from 'react'
import type { PiModelProviderSettings } from '@contracts'
import { useThreadClient, type ThreadClient } from './camp-client'
import { readErrorMessage } from './error-message'
import { UiText, uiAttribute } from './interface-language'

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
  { value: 'openai-completions', label: 'OpenAI 兼容（Chat Completions）', baseUrlPlaceholder: 'https://api.openai.com/v1' },
  { value: 'openai-responses', label: 'OpenAI Responses', baseUrlPlaceholder: 'https://api.openai.com/v1' },
  { value: 'openai-codex-responses', label: 'OpenAI Codex（Responses）', baseUrlPlaceholder: 'https://api.openai.com/v1' },
  { value: 'anthropic-messages', label: 'Anthropic（Claude）', baseUrlPlaceholder: 'https://api.anthropic.com' },
  { value: 'google-generative-ai', label: 'Google Gemini', baseUrlPlaceholder: 'https://generativelanguage.googleapis.com/v1beta' }
] as const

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
  const [error, setError] = useState<string | null>(null)
  const [completed, setCompleted] = useState(false)
  const sequence = useRef(0)
  const state = useRef({ saved, baseUrl, modelId, api, apiKey, busy })
  state.current = { saved, baseUrl, modelId, api, apiKey, busy }
  const accept = (next: PiModelProviderSettings): void => {
    // A stored protocol the selector does not know is kept verbatim; only a truly absent one
    // falls back to the default, so a Key-only save never rewrites the protocol.
    setSaved(next); setBaseUrl(next.baseUrl); setModelId(next.modelId); setApi(next.api || DEFAULT_PI_PROVIDER_API); setApiKey(''); setError(null)
  }

  useEffect(() => {
    let active = true
    const request = ++sequence.current
    setBusy('load'); setError(null)
    void client.request<PiModelProviderSettings>('pi.modelProvider.get', {}).then((next) => {
      if (active && sequence.current === request) accept(next)
    }).catch((nextError) => {
      if (active && sequence.current === request) setError(readErrorMessage(nextError))
    }).finally(() => {
      if (active && sequence.current === request) setBusy(null)
    })
    return () => { active = false }
  }, [client])

  const save = async (): Promise<void> => {
    const current = state.current
    if (current.busy || !current.saved) return
    const request = ++sequence.current
    setBusy('save'); setCompleted(false); setError(null)
    try {
      const next = await savePiModelProvider(client, {
        baseUrl: current.baseUrl, modelId: current.modelId, api: current.api, apiKey: current.apiKey, keyRevision: current.saved.keyRevision
      })
      if (sequence.current === request) { accept(next); setCompleted(true) }
    } catch (nextError) {
      if (sequence.current === request) setError(readErrorMessage(nextError))
    } finally {
      if (sequence.current === request) setBusy(null)
    }
  }

  const locked = disabled || busy !== null
  const hint = saved?.keyConfigured
    ? saved.keyLast4 ? uiAttribute('已保存 Key（末尾 {0}）；留空表示不修改。', saved.keyLast4) : uiAttribute('已保存 Key；留空表示不修改。')
    : uiAttribute('Key 只以环境变量引用写入 models.json，明文保存在本机加密存储中。')
  return <section className="runtime-startup-section">
    <div className="runtime-startup-section-heading"><label htmlFor={`${id}-api`}><UiText zh={"Pi 连接"}/></label></div>
    <div className="runtime-startup-path">
      <select id={`${id}-api`} value={api} disabled={locked} aria-label={uiAttribute('接口协议')}
        onChange={(event) => { setCompleted(false); setApi(event.target.value) }}>
        {piProviderApiChoices(api).map((choice) => <option key={choice.value} value={choice.value} disabled={!choice.selectable}>
          {choice.selectable ? <UiText zh={choice.label}/> : uiAttribute('{0}（当前配置，保持原样）', choice.label)}
        </option>)}
      </select>
    </div>
    <div className="runtime-startup-path">
      <input id={`${id}-base-url`} value={baseUrl} disabled={locked} spellCheck={false} autoComplete="off"
        aria-label={uiAttribute('网关地址')} placeholder={piProviderBaseUrlPlaceholder(api)} onChange={(event) => { setCompleted(false); setBaseUrl(event.target.value) }}/>
    </div>
    <div className="runtime-startup-path">
      <input id={`${id}-model`} value={modelId} disabled={locked} spellCheck={false} autoComplete="off"
        aria-label={uiAttribute('模型 ID')} placeholder={uiAttribute('模型 ID')} onChange={(event) => { setCompleted(false); setModelId(event.target.value) }}/>
    </div>
    <div className="runtime-startup-path">
      <input id={`${id}-key`} type="password" value={apiKey} disabled={locked} spellCheck={false} autoComplete="off"
        aria-label={uiAttribute('Key')} placeholder={uiAttribute('Key')} onChange={(event) => { setCompleted(false); setApiKey(event.target.value) }}/>
    </div>
    <p className="common-environment-hint">{hint}</p>
    <div className="runtime-startup-inspection">
      <span role="status" className="runtime-startup-result">{completed ? <UiText zh={"已保存"}/> : saved?.apiKeyEnv ?? ''}</span>
      <button className="quiet-button" type="button" disabled={locked || !saved} onClick={() => void save()}>{busy === 'save' ? uiAttribute('正在保存…') : uiAttribute('保存连接')}</button>
    </div>
    {error && <p className="inline-error" role="alert">{error}</p>}
  </section>
}
