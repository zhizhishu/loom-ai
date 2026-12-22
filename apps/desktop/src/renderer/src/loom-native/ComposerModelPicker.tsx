import { useRef, useState } from 'react'
import * as Menu from '@radix-ui/react-dropdown-menu'
import type { AgentProfile, MemberRuntimeConfiguration, ModelDescriptor, ModelSelection } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { useUiText } from '../interface-language'
import { saveAssistantRuntime } from './assistant-service'
import { Icon } from './icons'

export type ComposerModelCatalog = { status: 'loading' | 'error' | 'ready'; models: readonly ModelDescriptor[]; error?: string }
export type RuntimeSaved = (agentId: string, runtime: MemberRuntimeConfiguration, version: number) => Promise<void>

export function modelShortName(model?: ModelSelection) {
  return model?.mode === 'explicit' ? model.modelId.split('/').filter(Boolean).pop() || model.modelId : null
}

function sourceOf(model: ModelDescriptor) {
  const value = model.runtimeMetadata?.dshSource
  return value === 'web' || value === 'native' ? value : undefined
}
export function modelMenuValue(model: ModelDescriptor) {
  return JSON.stringify([model.id, sourceOf(model) ?? null])
}

const levelNames: Record<string, string> = {
  none: '关', off: '关', disabled: '关', minimal: '极低', low: '低', medium: '中', high: '高',
  xhigh: '超高', 'extra-high': '超高', max: '最高', auto: '自动', on: '开'
}

export function explicitModelSelection(row: ModelDescriptor): Extract<ModelSelection, { mode: 'explicit' }> {
  const dshSource = sourceOf(row)
  return { mode: 'explicit', modelId: row.id, options: Object.fromEntries(row.options.filter(option => option.defaultValue !== null).map(option => [option.key, option.defaultValue])), ...(dshSource ? { dshSource } : {}) }
}

export function ComposerModelPicker({ client, agent, group = false, catalog, theme = 'day', onSaved, onRetry }: {
  client: ThreadClient; agent: AgentProfile; group?: boolean; catalog: ComposerModelCatalog
  theme?: 'day' | 'night'; onSaved: RuntimeSaved; onRetry(): void
}) {
  const t = useUiText()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ error?: boolean; text: string } | null>(null)
  const pending = useRef(false)
  const runtime = agent.runtimeConfiguration
  const selection = runtime?.model
  const explicit = selection?.mode === 'explicit' ? selection : null
  const models = catalog.models.filter(row => !row.hidden && !row.deprecated)
  const selected = explicit && models.find(row => row.id === explicit.modelId && (!explicit.dshSource || sourceOf(row) === explicit.dshSource))
  const target = group ? t('主答助手：{0} · 模型', agent.displayName) : t('{0} · 模型', agent.displayName)
  const label = modelShortName(selection) ?? t('引擎默认')
  const thinkingOptions = (row?: ModelDescriptor | null) =>
    row?.options.filter(option => option.values.length && /think|reason|effort|思考|推理/i.test(option.key + ' ' + option.label)) ?? []
  const defaultRow = models.find(row => row.isDefault) ?? null
  const effectiveModel = selected
    ?? (defaultRow && thinkingOptions(defaultRow).length > 0
      ? defaultRow
      : models.find(row => row.id !== 'pi://runtime-default' && thinkingOptions(row).length > 0))
    ?? defaultRow
    ?? models[0]
    ?? null
  const thinking = thinkingOptions(effectiveModel)
  const disabled = busy || !runtime || catalog.status !== 'ready'

  const optionValue = (opt: ModelDescriptor['options'][number]) => explicit?.options[opt.key] ?? opt.defaultValue
  const displayLevel = (level: { value: string; label: string }) => t(levelNames[level.value.toLowerCase()] ?? (level.label || level.value))
  const first = thinking[0], current = first?.values.find(level => level.value === optionValue(first))
  const unavailable = disabled || !thinking.length || Boolean(explicit && !selected)
  const hint = explicit && !selected ? t('已选模型 {0} 不在当前列表里，不会自动切换', explicit.modelId)
    : !runtime ? t('请先为助手设置引擎') : catalog.status === 'loading' ? t('正在读取模型目录…')
    : catalog.status === 'error' ? t('模型目录暂不可用') : !thinking.length ? t('当前模型不支持调节思考等级') : t('思考档位')

  async function save(model: ModelSelection) {
    if (!runtime || disabled || pending.current) return
    pending.current = true; setBusy(true); setNotice(null)
    try {
      const choice = { ...runtime, model }
      const { version } = await saveAssistantRuntime({ client, agent, choice })
      // Keep the previous selection until Core confirms; rejection never paints the draft as saved.
      try {
        await onSaved(agent.agentId, choice, version)
        setNotice({ text: t('已保存，下次运行生效') })
      } catch (cause) {
        setNotice({ error: true, text: [t('模型已保存，刷新助手资料失败'), cause instanceof Error ? cause.message : ''].filter(Boolean).join('：') })
      }
    } catch (cause) {
      setNotice({ error: true, text: cause instanceof Error ? cause.message : t('模型保存失败，请重试') })
    } finally { pending.current = false; setBusy(false) }
  }

  const feedback = busy ? <small role="status">{t('正在保存模型…')}</small> : notice && <small role={notice.error ? 'alert' : 'status'}>{notice.text}</small>

  return <><Menu.Root><Menu.Trigger asChild><button type="button" className="ln-action" data-testid="composer-model"
    aria-label={target} title={target + ' · ' + label} style={{ borderRadius: 999, minWidth: 0, maxWidth: 'min(32vw, 14rem)', flexShrink: 1 }}>
    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span><Icon name="down" size={12}/>
  </button></Menu.Trigger><Menu.Portal><div className="ln-portal" data-theme={theme}>
    <Menu.Content className="ln-choice-menu" side="top" align="start" sideOffset={6} collisionPadding={8}
      aria-label={target} style={{ maxWidth: 'calc(100vw - 16px)', maxHeight: 'var(--radix-dropdown-menu-content-available-height)', overflowY: 'auto' }}>
      <Menu.Label>{target}</Menu.Label>
      {!runtime ? <small>{t('请先为助手设置引擎')}</small> : catalog.status === 'loading' ? <small>{t('正在读取模型目录…')}</small>
        : catalog.status === 'error' ? <><small>{catalog.error || t('模型目录暂不可用')}</small><Menu.Item className="ln-choice-item" onSelect={event => { event.preventDefault(); onRetry() }}>{t('重新读取')}</Menu.Item></>
        : <><Menu.RadioGroup value={explicit ? (selected ? modelMenuValue(selected) : '__missing') : '__default'}>
          <Menu.RadioItem className="ln-choice-item" value="__default" disabled={disabled} onSelect={event => {
            event.preventDefault(); if (explicit) void save({ mode: 'runtime_default' })
          }}><strong>{t('跟随引擎默认')}</strong><Menu.ItemIndicator><Icon name="check" size={14}/></Menu.ItemIndicator></Menu.RadioItem>
          {models.map(row => <Menu.RadioItem className="ln-choice-item" key={modelMenuValue(row)} value={modelMenuValue(row)} disabled={disabled}
            onSelect={event => {
              event.preventDefault(); if (selected === row) return
              void save(explicitModelSelection(row))
            }}><span><strong>{row.displayName || row.id}</strong>{(row.displayName !== row.id || sourceOf(row)) && <small>{[row.id, sourceOf(row)].filter(Boolean).join(' · ')}</small>}</span><Menu.ItemIndicator><Icon name="check" size={14}/></Menu.ItemIndicator></Menu.RadioItem>)}
        </Menu.RadioGroup>
        {explicit && !selected && <small>{t('已选模型 {0} 不在当前列表里，不会自动切换', explicit.modelId)}</small>}
        </>}
      {feedback}
    </Menu.Content></div></Menu.Portal></Menu.Root>
    <Menu.Root><Menu.Trigger asChild><button type="button" className="ln-action" data-testid="composer-thinking"
      disabled={unavailable} title={hint} style={{ borderRadius: 999, minWidth: 0, flexShrink: 1 }}>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{current && !(explicit && !selected) ? t('思考：{0}', displayLevel(current)) : t('思考')}</span><Icon name="down" size={12}/>
    </button></Menu.Trigger><Menu.Portal><div className="ln-portal" data-theme={theme}>
      <Menu.Content className="ln-choice-menu" side="top" align="end" sideOffset={6} collisionPadding={8}
        aria-label={t('思考档位')} style={{ maxWidth: 'calc(100vw - 16px)', maxHeight: 'var(--radix-dropdown-menu-content-available-height)', overflowY: 'auto' }}>
        {thinking.map(option => <div key={option.key}><Menu.Label>{thinking.length === 1 ? t('思考档位') : option.label}</Menu.Label>
          <Menu.RadioGroup aria-label={option.label} value={String(optionValue(option) ?? '')}>
            {option.values.map(level => <Menu.RadioItem key={level.value} value={level.value} disabled={unavailable} className="ln-choice-item" onSelect={event => {
              event.preventDefault()
              if (!effectiveModel || (explicit && level.value === optionValue(option))) return
              const base = explicit ?? explicitModelSelection(effectiveModel)
              void save({ ...base, options: { ...base.options, [option.key]: level.value } })
            }}>{displayLevel(level)}<Menu.ItemIndicator><Icon name="check" size={12}/></Menu.ItemIndicator></Menu.RadioItem>)}
          </Menu.RadioGroup></div>)}
        {feedback}
      </Menu.Content></div></Menu.Portal></Menu.Root></>
}
