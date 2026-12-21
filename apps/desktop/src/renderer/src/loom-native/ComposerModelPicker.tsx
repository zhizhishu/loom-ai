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

export function explicitModelSelection(row: ModelDescriptor): ModelSelection {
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
  const thinking = selected?.options.filter(option => option.values.length && /think|reason|effort|思考|推理/i.test(option.key + ' ' + option.label)) ?? []
  const disabled = busy || !runtime || catalog.status !== 'ready'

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

  return <Menu.Root><Menu.Trigger asChild><button type="button" className="ln-action" data-testid="composer-model"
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
        {explicit && thinking.map(option => <div key={option.key}><Menu.Separator/><Menu.Label>{t('思考档位')} · {option.label}</Menu.Label>
          <Menu.RadioGroup aria-label={option.label} value={String(explicit.options[option.key] ?? option.defaultValue ?? '')} style={{ display: 'flex', flexWrap: 'wrap' }}>
            {option.values.map(level => <Menu.RadioItem key={level.value} value={level.value} disabled={disabled} className="ln-choice-item" onSelect={event => {
              event.preventDefault()
              if (level.value !== (explicit.options[option.key] ?? option.defaultValue)) void save({ ...explicit, options: { ...explicit.options, [option.key]: level.value } })
            }}>{level.label}<Menu.ItemIndicator><Icon name="check" size={12}/></Menu.ItemIndicator></Menu.RadioItem>)}
          </Menu.RadioGroup></div>)}</>}
      {busy ? <small role="status">{t('正在保存模型…')}</small> : notice && <small role={notice.error ? 'alert' : 'status'}>{notice.text}</small>}
    </Menu.Content></div></Menu.Portal></Menu.Root>
}
