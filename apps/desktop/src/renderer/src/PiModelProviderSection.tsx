import { useEffect, useId, useRef, useState } from 'react'
import type { PiModelProviderSettings } from '@contracts'
import type { ProductRuntimeCheckResult } from './runtime-check'
import { useThreadClient, type ThreadClient } from './camp-client'
import { readErrorMessage } from './error-message'
import { UiText, uiAttribute } from './interface-language'
import { Icon, type IconName } from './loom-native/icons'
import { FormMessage } from './loom-native/Controls'
import { SettingRow } from './loom-native/SettingsPrimitives'

type PiLimits = Pick<PiModelProviderSettings,
  'contextWindow' | 'maxTokens' | 'compactionEnabled' | 'compactionReserveTokens' | 'compactionKeepRecentTokens'>

export type PiModelProviderDraft = PiLimits & {
  baseUrl: string
  modelId: string
  /** Omit only for another stored model whose effective protocol an old server did not report. */
  api?: string
  /** Empty keeps the key already stored in the shared runtime environment. */
  apiKey: string
  /** Whether this model exposes Pi thinking levels. */
  reasoning: boolean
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

/** Saved models plus this protocol's known placeholder; the field stays free-form. */
export function piModelIdSuggestions(settings: PiModelProviderSettings | null, api: string): string[] {
  const ids: string[] = []
  const add = (value: string | undefined): void => {
    const id = value?.trim()
    if (id && !ids.includes(id)) ids.push(id)
  }
  add(settings?.modelId)
  for (const id of settings?.modelIds ?? []) add(id)
  for (const model of settings?.modelLimits ?? []) add(model.id)
  if (isPiProviderApi(api)) add(piProviderModelPlaceholder(api))
  return ids
}

export function piProviderStatusText({ busy, errorSource, completed, dirty, saved }: {
  busy: 'load' | 'save' | null; errorSource: 'load' | 'save' | null; completed: boolean; dirty: boolean; saved: boolean
}): string {
  return busy === 'load' ? uiAttribute('正在读取…')
    : busy === 'save' ? uiAttribute('正在保存…')
      : errorSource === 'load' ? uiAttribute('读取失败')
        : errorSource === 'save' ? uiAttribute('保存失败')
          : completed ? uiAttribute('已保存，下次运行 Pi 时生效')
            : dirty ? uiAttribute('有未保存更改')
              : saved ? uiAttribute('配置已保存') : ''
}

/**
 * Pi thinking levels are decided per model. The backend runs this exact rule when it first saves a
 * model (`pi_provider_settings::model_id_suggests_reasoning`); this copy is the form's default when
 * nothing is stored yet. A stored flag, true or false, is the user's choice and always wins.
 */
export function piModelReasoningSupported(modelId: string): boolean {
  const id = modelId.toLowerCase()
  if (['deepseek', 'reasoner', 'thinking', 'qwq', 'qwen3', 'gpt-5', 'claude'].some((marker) => id.includes(marker))) return true
  return id.split(/[^a-z0-9]+/).some((token) => token === 'r1' || token === 'o1' || token === 'o3' || token === 'o4')
}

/** A stored model's flag; models saved before this field existed report nothing and stay unknown. */
function storedPiModelReasoning(settings: PiModelProviderSettings | null): boolean | null {
  const value = (settings as { reasoning?: unknown } | null)?.reasoning
  return typeof value === 'boolean' ? value : null
}

const PI_PRESETS = [
  { label: '128K / 32K', contextWindow: 128_000, maxTokens: 32_768 },
  { label: '200K / 64K', contextWindow: 200_000, maxTokens: 65_536 },
  { label: '1M / 64K', contextWindow: 1_000_000, maxTokens: 65_536 }
] as const

const COMPACTION_MIN_RESERVE_TOKENS = 1024
const COMPACTION_PERCENT_STEP = 0.1

type PiModelEdit = PiLimits & { reservePercent?: number }
const EMPTY_MODEL_EDITS: PiModelEdit = {}

/** Trigger-ratio bounds from reserve ∈ [1024, floor(window / 2)], rounded inward to 0.1%. */
export function piCompactionPercentBounds(contextWindow: number): { min: number; max: number; step: number } {
  const size = Number.isFinite(contextWindow) && contextWindow >= 4096 ? contextWindow : 4096
  const half = Math.floor(size / 2)
  const min = Math.ceil(((size - half) * 1000) / size) / 10
  const max = Math.floor(((size - COMPACTION_MIN_RESERVE_TOKENS) * 1000) / size) / 10
  return { min, max, step: COMPACTION_PERCENT_STEP }
}

export function piCompactionReserveForPercent(contextWindow: number, percent: number): number {
  const size = Number.isFinite(contextWindow) && contextWindow >= 4096 ? contextWindow : 4096
  const { min, max } = piCompactionPercentBounds(size)
  const clamped = Math.min(max, Math.max(min, Number.isFinite(percent) ? percent : max))
  const reserve = Math.round(size * (100 - clamped) / 100)
  return Math.min(Math.floor(size / 2), Math.max(COMPACTION_MIN_RESERVE_TOKENS, reserve))
}

export function piCompactionTriggerPercent(contextWindow: number, reserveTokens: number): number | null {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0 || !Number.isFinite(reserveTokens)) return null
  return 100 * (contextWindow - reserveTokens) / contextWindow
}

/** Slider display value clamped into bounds and aligned to the 0.1% step. */
export function piCompactionSliderValue(contextWindow: number, reserveTokens: number): number {
  const { min, max } = piCompactionPercentBounds(contextWindow)
  const percent = piCompactionTriggerPercent(contextWindow, reserveTokens)
  return Math.round(Math.min(max, Math.max(min, percent ?? min)) * 10) / 10
}

function piModelPreset(modelId: string) {
  return /deepseek-v4|gemini/i.test(modelId) ? PI_PRESETS[2] : /claude/i.test(modelId) ? PI_PRESETS[1] : PI_PRESETS[0]
}

/** Stored limits for any model: modelLimits first, then the current model's own fields, then PiLimits::resolve. */
export function piModelSuggestedLimits(saved: PiModelProviderSettings | null, modelId: string): { contextWindow: number; maxTokens: number } {
  const id = modelId.trim()
  const stored = saved?.modelLimits?.find(model => model.id === id)
  const current = saved?.modelId === id ? saved : null
  const contextWindow = stored?.contextWindow ?? current?.contextWindow
  const maxTokens = stored?.maxTokens ?? current?.maxTokens
  if (typeof contextWindow === 'number' && typeof maxTokens === 'number') {
    return { contextWindow, maxTokens: Math.min(contextWindow, maxTokens) }
  }
  const preset = piModelPreset(id)
  return { contextWindow: preset.contextWindow, maxTokens: preset.maxTokens }
}

function piStoredModelReasoning(saved: PiModelProviderSettings | null, modelId: string): boolean | null {
  const id = modelId.trim()
  const stored = saved?.modelLimits?.find(model => model.id === id)
  if (typeof stored?.reasoning === 'boolean') return stored.reasoning
  return saved?.modelId === id ? storedPiModelReasoning(saved) : null
}

/** The effective protocol a stored model already uses; absent on older snapshots or free-form IDs. */
function piStoredModelApi(saved: PiModelProviderSettings | null, modelId: string): string | undefined {
  const id = modelId.trim()
  if (!saved) return undefined
  const stored = saved.modelLimits?.find(model => model.id === id)
  if (stored?.api) return stored.api
  return saved.modelId === id ? saved.api || DEFAULT_PI_PROVIDER_API : undefined
}

function piIsStoredModel(saved: PiModelProviderSettings | null, modelId: string): boolean {
  const id = modelId.trim()
  if (!saved || !id) return false
  return saved.modelId === id || saved.modelIds.includes(id) || (saved.modelLimits?.some(model => model.id === id) ?? false)
}

// Mirror PiLimits::resolve: model limits belong to one ID; compaction is shared.
function piLimits(saved: PiModelProviderSettings | null, modelId: string, edits: PiLimits = {}, reservePercent?: number): Required<PiLimits> {
  const baseline = piModelSuggestedLimits(saved, modelId)
  const contextWindow = edits.contextWindow ?? baseline.contextWindow
  const half = Math.floor(contextWindow / 2)
  const inheritedReserve = Math.max(COMPACTION_MIN_RESERVE_TOKENS, Math.min(half, saved?.compactionReserveTokens ?? 16_384))
  const percentReserve = reservePercent !== undefined && Number.isFinite(contextWindow) && contextWindow >= 4096
    ? piCompactionReserveForPercent(contextWindow, reservePercent) : undefined
  return {
    contextWindow,
    maxTokens: edits.maxTokens ?? Math.min(contextWindow, baseline.maxTokens),
    compactionEnabled: edits.compactionEnabled ?? saved?.compactionEnabled ?? true,
    compactionReserveTokens: edits.compactionReserveTokens ?? percentReserve ?? inheritedReserve,
    compactionKeepRecentTokens: edits.compactionKeepRecentTokens
      ?? Math.max(COMPACTION_MIN_RESERVE_TOKENS, Math.min(half, saved?.compactionKeepRecentTokens ?? 20_000))
  }
}

function inRange(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max
}

function limitError(limits: Required<PiLimits>): string | null {
  const { contextWindow, maxTokens, compactionEnabled, compactionReserveTokens, compactionKeepRecentTokens } = limits
  const half = Math.floor(contextWindow / 2)
  if (!inRange(contextWindow, 4096, 2_000_000)) return uiAttribute('上下文窗口需为 4,096 到 2,000,000 之间的整数')
  if (!inRange(maxTokens, 256, contextWindow)) return uiAttribute('最大输出长度需为 256 到 {0} 之间的整数', contextWindow.toLocaleString('en-US'))
  if (compactionEnabled && (!inRange(compactionReserveTokens, 1024, half) || !inRange(compactionKeepRecentTokens, 1024, half))) {
    return uiAttribute('预留空间和保留的对话长度都需为 1,024 到 {0} 之间的整数', half.toLocaleString('en-US'))
  }
  return null
}

function compactionPreview(limits: Required<PiLimits>): string {
  if (!limits.compactionEnabled) return uiAttribute('已关闭自动压缩，超过上下文上限后模型会报错')
  const trigger = limits.contextWindow - limits.compactionReserveTokens
  return uiAttribute('用到约 {0} / {1}（{2}%）时压缩，保留最近约 {3} tokens 的对话',
    trigger.toLocaleString('en-US'), limits.contextWindow.toLocaleString('en-US'),
    (100 * trigger / limits.contextWindow).toFixed(2), limits.compactionKeepRecentTokens.toLocaleString('en-US'))
}

/**
 * Saves the one Pi provider section with its shared environment key, then asks the existing
 * runtime check to revalidate Pi. The key never comes back: only its name and last four
 * characters are read, so this form cannot show or re-send a stored key.
 */
export async function savePiModelProvider(client: Pick<ThreadClient, 'request'>, draft: PiModelProviderDraft, onCheckProblem?: () => void): Promise<PiModelProviderSettings> {
  const baseUrl = draft.baseUrl.trim(), modelId = draft.modelId.trim(), apiKey = draft.apiKey.trim()
  const { contextWindow, maxTokens, compactionEnabled, compactionReserveTokens, compactionKeepRecentTokens } = draft
  if (!baseUrl) throw new Error(uiAttribute('请填写网关地址'))
  if (!modelId) throw new Error(uiAttribute('请填写模型 ID'))
  const saved = await client.request<PiModelProviderSettings>('pi.modelProvider.save', {
    baseUrl, modelId, keyRevision: draft.keyRevision, reasoning: draft.reasoning,
    ...(draft.api !== undefined ? { api: draft.api } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(compactionEnabled !== undefined ? { compactionEnabled } : {}),
    ...(compactionReserveTokens !== undefined ? { compactionReserveTokens } : {}),
    ...(compactionKeepRecentTokens !== undefined ? { compactionKeepRecentTokens } : {}),
    ...(apiKey ? { apiKey } : {})
  })
  // The write has already committed; a failed check must never invite a second key submission.
  try {
    const result = await client.request<ProductRuntimeCheckResult>('runtime.product.check', { runtimeKind: 'pi' })
    if (!result?.ready) onCheckProblem?.()
  } catch { onCheckProblem?.() }
  return saved
}

export function PiModelProviderSection({ disabled, onDraftState }: { disabled: boolean; onDraftState?(dirty: boolean, saving: boolean): void }): React.JSX.Element {
  const client = useThreadClient()
  const id = useId()
  const [saved, setSaved] = useState<PiModelProviderSettings | null>(null)
  const [baseUrl, setBaseUrl] = useState(''), [modelId, setModelId] = useState(''), [api, setApi] = useState<string>(DEFAULT_PI_PROVIDER_API), [apiKey, setApiKey] = useState('')
  // Manual thinking toggles are per model; only free-form IDs carry a preference between each other.
  const [reasoningByModel, setReasoningByModel] = useState<Record<string, boolean>>({})
  const [freeFormReasoning, setFreeFormReasoning] = useState<boolean | null>(null)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  // Edits are kept per model ID so switching models never leaks one model's values into another.
  const [editsByModel, setEditsByModel] = useState<Record<string, PiModelEdit>>({})
  // Explicit protocol picks are per model so switching to a stored model restores its own api.
  const [apiByModel, setApiByModel] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<'load' | 'save' | null>('load')
  const [errorState, setErrorState] = useState<{ message: string; source: 'load' | 'save' } | null>(null)
  const error = errorState?.message ?? null
  const [completed, setCompleted] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [retry, setRetry] = useState(0)
  const [checkProblem, setCheckProblem] = useState(false)
  const sequence = useRef(0)
  const modelKey = modelId.trim()
  const { reservePercent, ...edits } = editsByModel[modelKey] ?? EMPTY_MODEL_EDITS
  const declaredReasoning = piStoredModelReasoning(saved, modelId)
  const modelReasoningBaseline = declaredReasoning ?? piModelReasoningSupported(modelId.trim())
  const carriedReasoning = piIsStoredModel(saved, modelKey) ? undefined : freeFormReasoning ?? undefined
  const reasoning = Object.hasOwn(reasoningByModel, modelKey) ? reasoningByModel[modelKey]! : carriedReasoning ?? modelReasoningBaseline
  const limits = piLimits(saved, modelId, edits, reservePercent)
  const suggested = piModelSuggestedLimits(saved, modelId)
  const invalid = limitError(limits)
  // Submit only explicit changes, not preview defaults or hidden inputs. Key-only saves
  // keep the native values even when an older server didn't include them in its snapshot.
  const changes: PiLimits = { ...edits }
  if (reservePercent !== undefined && edits.compactionReserveTokens === undefined) {
    changes.compactionReserveTokens = limits.compactionReserveTokens
  }
  if (!limits.compactionEnabled) {
    delete changes.compactionReserveTokens
    delete changes.compactionKeepRecentTokens
  }
  for (const field of Object.keys(changes) as (keyof PiLimits)[]) {
    const baseline = field === 'contextWindow' || field === 'maxTokens' ? suggested[field] : saved?.[field]
    if (changes[field] === baseline) delete changes[field]
  }
  // On older snapshots the server alone knows the target model's protocol. An untouched
  // selector must not silently assign the previous model's API to it.
  const preserveApi = piIsStoredModel(saved, modelKey) && !piStoredModelApi(saved, modelKey)
    && !Object.hasOwn(apiByModel, modelKey)
  const form = { saved, baseUrl, modelId, api: preserveApi ? undefined : api, apiKey, reasoning, changes, invalid, busy }
  const state = useRef(form)
  state.current = form
  const applySnapshot = (next: PiModelProviderSettings): void => {
    // A stored protocol the selector does not know is kept verbatim; only a truly absent one
    // falls back to the default, so a Key-only save never rewrites the protocol.
    setSaved(next); setBaseUrl(next.baseUrl); setModelId(next.modelId); setApi(next.api || DEFAULT_PI_PROVIDER_API); setApiKey(''); setErrorState(null)
    setShowKey(false)
  }
  const acceptLoaded = (next: PiModelProviderSettings): void => {
    applySnapshot(next)
    setEditsByModel({}); setReasoningByModel({}); setFreeFormReasoning(null); setApiByModel({})
  }
  const acceptSaved = (next: PiModelProviderSettings, committedId: string): void => {
    applySnapshot(next)
    // Only the saved model's draft is committed; other models keep their uncommitted inputs.
    function withoutSaved<T>(previous: Record<string, T>) {
      if (!Object.hasOwn(previous, committedId)) return previous
      const remaining = { ...previous }
      delete remaining[committedId]
      return remaining
    }
    setEditsByModel(withoutSaved)
    setReasoningByModel(withoutSaved)
    setApiByModel(withoutSaved)
    setFreeFormReasoning(null)
  }

  useEffect(() => {
    let active = true
    const request = ++sequence.current
    // Loading a snapshot (initial mount, retry, or a new client) never carries another client's draft.
    setEditsByModel({}); setReasoningByModel({}); setFreeFormReasoning(null); setApiByModel({})
    setBusy('load'); setErrorState(null); setCompleted(false); setCheckProblem(false)
    void client.request<PiModelProviderSettings>('pi.modelProvider.get', {}).then((next) => {
      if (active && sequence.current === request) acceptLoaded(next)
    }).catch((nextError) => {
      if (active && sequence.current === request) setErrorState({ message: readErrorMessage(nextError), source: 'load' })
    }).finally(() => {
      if (active && sequence.current === request) setBusy(null)
    })
    return () => { active = false; sequence.current++ }
  }, [client, retry])

  const save = async (): Promise<void> => {
    const current = state.current
    if (current.busy || !current.saved || current.invalid) return
    const request = ++sequence.current
    setBusy('save'); setCompleted(false); setErrorState(null); setCheckProblem(false)
    try {
      const next = await savePiModelProvider(client, {
        baseUrl: current.baseUrl, modelId: current.modelId, api: current.api, apiKey: current.apiKey,
        keyRevision: current.saved.keyRevision, reasoning: current.reasoning, ...current.changes
      }, () => { if (sequence.current === request) setCheckProblem(true) })
      if (sequence.current === request) { acceptSaved(next, current.modelId.trim()); setCompleted(true) }
    } catch (nextError) {
      if (sequence.current === request) setErrorState({ message: readErrorMessage(nextError), source: 'save' })
    } finally {
      if (sequence.current === request) setBusy(null)
    }
  }

  const locked = disabled || busy !== null || saved === null
  const reasoningDirty = reasoning !== modelReasoningBaseline
  const dirty = saved !== null && (
    baseUrl !== saved.baseUrl || modelId !== saved.modelId || api !== (saved.api || DEFAULT_PI_PROVIDER_API) || apiKey.trim() !== ''
    || reasoningDirty || Object.keys(changes).length > 0
  )
  useEffect(() => { onDraftState?.(dirty, busy === 'save') }, [dirty, busy, onDraftState])
  const hint = saved?.keyConfigured
    ? saved.keyLast4 ? uiAttribute('当前 Key 尾号为 {0}，留空沿用', saved.keyLast4) : uiAttribute('留空沿用已保存的 Key')
    : uiAttribute('Key 在本机加密保存，models.json 只记录变量名')
  const statusText = completed && checkProblem ? uiAttribute('配置已保存') : piProviderStatusText({ busy, errorSource: errorState?.source ?? null, completed, dirty, saved: saved !== null })
  const statusTone = error ? 'is-error' : busy === 'save' || dirty ? 'is-dirty' : completed || saved ? 'is-ok' : ''
  const radioName = `${id}-api`
  const changeLimits = (next: PiLimits): void => {
    setCompleted(false)
    setEditsByModel(previous => ({ ...previous, [modelKey]: { ...previous[modelKey], ...next } }))
  }
  const clearReservePercent = (): void => {
    setEditsByModel(previous => {
      const current = previous[modelKey]
      if (!current || current.reservePercent === undefined) return previous
      return { ...previous, [modelKey]: { ...current, reservePercent: undefined } }
    })
  }
  const changeReservePercent = (percent: number): void => {
    setCompleted(false)
    setEditsByModel(previous => {
      const current = { ...previous[modelKey] }
      delete current.compactionReserveTokens
      return { ...previous, [modelKey]: { ...current, reservePercent: percent } }
    })
  }
  const changeModelId = (next: string): void => {
    setCompleted(false)
    const to = next.trim()
    if (to !== modelKey) {
      // Stored models restore their own (or explicitly picked) protocol; free-form IDs keep the current one.
      const targetApi = Object.hasOwn(apiByModel, to) ? apiByModel[to] : piStoredModelApi(saved, to)
      if (targetApi) setApi(targetApi)
      const sourcePercent = editsByModel[modelKey]?.reservePercent
      // A dragged ratio follows the new model unless that model already has its own reserve choice.
      if (sourcePercent !== undefined) {
        setEditsByModel(previous => {
          const target = previous[to]
          if (target && (target.reservePercent !== undefined || target.compactionReserveTokens !== undefined)) return previous
          return { ...previous, [to]: { ...target, reservePercent: sourcePercent } }
        })
      }
    }
    setModelId(next)
  }
  const tokenInput = (field: Exclude<keyof PiLimits, 'compactionEnabled'>, label: string, min: number, max: number) => {
    const value = limits[field]
    return <label className="pi-provider-field">
      <span>{label}</span>
      <input aria-label={label} type="number" inputMode="numeric" step={1} min={min} max={Number.isFinite(max) ? max : undefined}
        value={Number.isFinite(value) ? value : ''} disabled={locked || !advancedOpen}
        aria-invalid={!inRange(value, min, max)} onChange={event => {
          if (field === 'compactionReserveTokens') clearReservePercent()
          changeLimits({ [field]: event.target.valueAsNumber })
        }}/>
    </label>
  }
  const half = Math.floor(limits.contextWindow / 2)
  const preset = PI_PRESETS.find(option => option.contextWindow === limits.contextWindow && option.maxTokens === limits.maxTokens)
  const triggerPercent = piCompactionTriggerPercent(limits.contextWindow, limits.compactionReserveTokens)
  const percentBounds = piCompactionPercentBounds(limits.contextWindow)
  const windowValid = inRange(limits.contextWindow, 4096, 2_000_000)
  const percentText = triggerPercent === null ? '—' : `${triggerPercent.toFixed(2)}%`
  const sliderValue = piCompactionSliderValue(limits.contextWindow, limits.compactionReserveTokens)
  const sliderText = triggerPercent === null ? uiAttribute('压缩触发比例')
    : uiAttribute('{0}% 时压缩，预留 {1} tokens', triggerPercent.toFixed(2), limits.compactionReserveTokens.toLocaleString('en-US'))
  const restoreDisabled = locked || !advancedOpen || (limits.contextWindow === suggested.contextWindow && limits.maxTokens === suggested.maxTokens)
  return <form className="runtime-startup-section pi-provider-panel" aria-label={uiAttribute('Pi 连接')} noValidate
    onSubmit={event => { event.preventDefault(); if (!locked && dirty) void save() }}>
    <h3 className="pi-provider-kicker"><UiText zh={"接口协议"}/></h3>

    <div className="pi-provider-group" role="radiogroup" aria-label={uiAttribute('接口协议')}>
      {piProviderApiChoices(api).map((choice) => {
        const option = PI_PROVIDER_API_OPTIONS.find((item) => item.value === choice.value)
        const label = option?.shortLabel ?? choice.label
        const detail = option?.detail ?? uiAttribute('{0}（当前配置，保持原样）', choice.label)
        return <label className={`pi-api-option${!preserveApi && choice.value === api ? ' is-selected' : ''}${choice.selectable ? '' : ' is-locked'}`} key={choice.value}>
          <input className="pi-api-input" type="radio" name={radioName} value={choice.value} checked={!preserveApi && choice.value === api}
            disabled={locked || !choice.selectable} aria-label={option ? `${label} · ${detail}` : uiAttribute('{0}（当前配置，保持原样）', choice.label)}
            onChange={() => {
              if (!choice.selectable) return
              setCompleted(false); setApi(choice.value)
              setApiByModel(previous => ({ ...previous, [modelKey]: choice.value }))
            }}/>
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
      <small id={`${id}-base-url-hint`}><UiText zh={"填写服务商提供的基础地址，不含具体接口路径"}/></small>
    </label>

    <div className="pi-provider-secret-card">
      <header><strong><UiText zh={"模型与密钥"}/></strong><span>{saved?.apiKeyEnv ?? ''}</span></header>
      <div className="pi-provider-secret-grid">
        <label className="pi-provider-field" htmlFor={`${id}-model`}>
          <span><UiText zh={"模型 ID"}/></span>
          <input id={`${id}-model`} value={modelId} disabled={locked} spellCheck={false} autoComplete="off"
            list={`${id}-model-list`} aria-label={uiAttribute('模型 ID')} placeholder={piProviderModelPlaceholder(api)}
            onChange={(event) => changeModelId(event.target.value)}/>
        </label>
        <div className="pi-provider-field">
          <label htmlFor={`${id}-key`}><UiText zh={"Key"}/></label>
          <div className="pi-provider-key-entry"><input id={`${id}-key`} type={showKey ? 'text' : 'password'} value={apiKey} disabled={locked} spellCheck={false} autoComplete="off"
            aria-label={uiAttribute('Key')} placeholder={saved?.keyConfigured ? uiAttribute('输入新 Key') : uiAttribute('粘贴 API Key')} aria-describedby={`${id}-key-hint`}
            onChange={(event) => { setCompleted(false); setApiKey(event.target.value); if (!event.target.value) setShowKey(false) }}/>
            <button type="button" className="quiet-button" disabled={locked || !apiKey} aria-controls={`${id}-key`}
              aria-label={uiAttribute('显示新输入的 Key')} aria-pressed={showKey} onClick={() => setShowKey(visible => !visible)}>{showKey ? uiAttribute('隐藏') : uiAttribute('显示')}</button></div>
        </div>
      </div>
      <p id={`${id}-key-hint`} className="pi-provider-key-hint">{hint}</p>
      <SettingRow title={uiAttribute('支持思考')} description={
        <span id={`${id}-reasoning-hint`}><UiText zh={"按模型名预选，打开后可在对话里调整思考深度"}/></span>
      }>
        <button type="button" className="ln-toggle" role="switch" aria-checked={reasoning} aria-label={uiAttribute('支持思考')}
          aria-describedby={`${id}-reasoning-hint`} disabled={locked}
          onClick={() => {
            setCompleted(false)
            const value = !reasoning
            setReasoningByModel(previous => ({ ...previous, [modelKey]: value }))
            if (!piIsStoredModel(saved, modelKey)) setFreeFormReasoning(value)
          }}><i/></button>
      </SettingRow>
    </div>
    <datalist id={`${id}-model-list`}>
      {piModelIdSuggestions(saved, api).map(model => <option key={model} value={model}/>)}
    </datalist>

    <div className="pi-advanced">
      <button className="pi-advanced-trigger" type="button" aria-expanded={advancedOpen} aria-controls={`${id}-advanced`}
        aria-label={uiAttribute('高级设置（上下文与压缩）')} aria-describedby={`${id}-summary`}
        onClick={() => setAdvancedOpen(open => !open)}>
        <span><strong><UiText zh={"高级设置（上下文与压缩）"}/></strong>
          <small id={`${id}-summary`}>{preset?.label ?? uiAttribute('自定义')} · {limits.compactionEnabled ? uiAttribute('自动压缩已开启') : uiAttribute('自动压缩已关闭')}</small>
        </span>
        <Icon name="right" size={16}/>
      </button>
      <div id={`${id}-advanced`} className="ln-collapse" data-open={advancedOpen} aria-hidden={!advancedOpen}>
        <div>
          <div className="pi-provider-secret-card">
            <div className="pi-preset-group" role="group" aria-label={uiAttribute('上下文与输出预设')}>
              {PI_PRESETS.map(({ label, contextWindow, maxTokens }) => <button key={label} type="button"
                disabled={locked || !advancedOpen} aria-pressed={preset?.label === label}
                onClick={() => changeLimits({ contextWindow, maxTokens })}>{label}</button>)}
            </div>
            <div className="pi-provider-secret-grid">
              {tokenInput('contextWindow', uiAttribute('上下文窗口（tokens）'), 4096, 2_000_000)}
              {tokenInput('maxTokens', uiAttribute('最大输出长度（tokens）'), 256, limits.contextWindow)}
            </div>
            <div className="pi-provider-key-hint">
              <button type="button" className="quiet-button" disabled={restoreDisabled}
                aria-label={uiAttribute('恢复当前模型建议值')}
                onClick={() => changeLimits({ contextWindow: suggested.contextWindow, maxTokens: suggested.maxTokens })}>
                <UiText zh={"恢复当前模型建议值"}/>
              </button>
            </div>
            <SettingRow title={uiAttribute('自动压缩')} description={
              <span id={`${id}-compaction-hint`} aria-live="polite">{invalid ? null : compactionPreview(limits)}</span>
            }>
              <button type="button" className="ln-toggle" role="switch" aria-checked={limits.compactionEnabled}
                aria-label={uiAttribute('自动压缩')} aria-describedby={`${id}-compaction-hint`} disabled={locked || !advancedOpen}
                onClick={() => changeLimits({ compactionEnabled: !limits.compactionEnabled })}><i/></button>
            </SettingRow>
            {limits.compactionEnabled && <>
              <label className="pi-provider-field" htmlFor={`${id}-trigger`}>
                <span><UiText zh={"压缩触发比例"}/> · {percentText}</span>
                <input id={`${id}-trigger`} type="range"
                  aria-label={uiAttribute('压缩触发比例')} aria-valuetext={sliderText} aria-describedby={`${id}-compaction-hint`}
                  min={percentBounds.min} max={percentBounds.max} step={percentBounds.step}
                  value={sliderValue} disabled={locked || !advancedOpen || !windowValid}
                  aria-invalid={!inRange(limits.compactionReserveTokens, COMPACTION_MIN_RESERVE_TOKENS, half)}
                  onChange={event => {
                    const percent = Number(event.target.value)
                    if (Number.isFinite(percent)) changeReservePercent(percent)
                  }}/>
              </label>
              <div className="pi-provider-secret-grid">
                {tokenInput('compactionReserveTokens', uiAttribute('预留空间（tokens）'), 1024, half)}
                {tokenInput('compactionKeepRecentTokens', uiAttribute('保留近期对话（tokens）'), 1024, half)}
              </div>
            </>}
          </div>
        </div>
      </div>
      {invalid && <FormMessage error>{invalid}</FormMessage>}
    </div>

    <footer className="pi-provider-footer">
      <span role="status" className={`pi-provider-status ${statusTone}`}>{statusText}</span>
      {errorState?.source === 'load' && <button type="button" className="quiet-button" disabled={disabled || busy !== null} onClick={() => setRetry(value => value + 1)}><UiText zh="重试"/></button>}
      <button className="quiet-button pi-provider-save" type="submit" disabled={locked || !dirty || !!invalid}>
        {busy === 'save' ? uiAttribute('正在保存…') : uiAttribute('保存连接')}
      </button>
    </footer>
    {completed && checkProblem && <p role="status">{uiAttribute('连接已保存，但未确认可用。请在高级选项里检查状态。')}</p>}
    {error && <FormMessage error>{error}</FormMessage>}
  </form>
}
