import { useRef, useState } from 'react'
import * as Menu from '@radix-ui/react-dropdown-menu'
import type { AgentProfile, MemberRuntimeConfiguration, ModelDescriptor, ModelSelection } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { useUiText } from '../interface-language'
import { saveAssistantRuntime } from './assistant-service'
import { Icon } from './icons'
import { useSortableList } from './useSortableList'
import { FullPermissionToggle } from './FullPermissionToggle'
import type { ComputerAgentPort } from './host-services'
import { defaultModel, isExplicitModel, modelChoices, modelDisplayName, modelShortName, modelSourceLabel } from './composer-model-label'

export type ComposerModelCatalog = { status: 'loading' | 'error' | 'ready'; models: readonly ModelDescriptor[]; error?: string }
export type RuntimeSaved = (agentId: string, runtime: MemberRuntimeConfiguration, version: number) => Promise<void>

function sourceOf(model: ModelDescriptor) {
  const value = model.runtimeMetadata?.dshSource
  return value === 'web' || value === 'native' ? value : undefined
}
export function modelMenuValue(model: ModelDescriptor) {
  return JSON.stringify([model.id, sourceOf(model) ?? null])
}

const levelNames: Record<string, string> = {
  none: '关', off: '关', disabled: '关', minimal: '极低', low: '低', medium: '中', high: '高',
  xhigh: '极高', 'extra-high': '极高', max: '最高', auto: '自动', on: '开'
}

export function thinkingLevelName(level: { value: string; label: string }) {
  return levelNames[level.value.toLowerCase()] ?? (level.label || level.value)
}

export function thinkingLevelChoiceLabel(adapterKind: string | undefined, option: ModelDescriptor['options'][number], choice: { value: string; label: string }) {
  return adapterKind === 'pi' && option.key === 'thinking_level' ? thinkingLevelName(choice) : (choice.label || choice.value)
}

function piThinkingLevels(model?: ModelDescriptor | null, adapterKind?: string) {
  const raw = model?.runtimeMetadata?.piThinkingLevels
  return adapterKind === 'pi' && Array.isArray(raw)
    ? raw.filter((value): value is string => typeof value === 'string') : []
}

/** Shared Pi `thinking_level` candidate filter: only a Pi model with declared menu levels narrows. */
export function thinkingLevelValues(model: ModelDescriptor | null | undefined, adapterKind: string | undefined, option: ModelDescriptor['options'][number]) {
  const allowed = piThinkingLevels(model, adapterKind)
  return allowed.length && option.key === 'thinking_level'
    ? option.values.filter(level => allowed.includes(level.value)) : option.values
}

export function explicitModelSelection(row: ModelDescriptor, adapterKind?: string): Extract<ModelSelection, { mode: 'explicit' }> {
  const dshSource = sourceOf(row)
  const narrowed = piThinkingLevels(row, adapterKind).length > 0
  const options = Object.fromEntries(row.options.filter(option => option.defaultValue !== null
    && (!narrowed || option.key !== 'thinking_level' || thinkingLevelValues(row, adapterKind, option).some(choice => choice.value === option.defaultValue)))
    .map(option => [option.key, option.defaultValue]))
  return { mode: 'explicit', modelId: row.id, options, ...(dshSource ? { dshSource } : {}) }
}

export function ComposerModelPicker({ client, agent, permissions, catalog, theme = 'day', onSaved, onRetry, onUnconfirmed, surface = 'composer' }: {
  client: ThreadClient; agent: AgentProfile; permissions?: ComputerAgentPort | null; catalog: ComposerModelCatalog
  theme?: 'day' | 'night'; onSaved: RuntimeSaved; onRetry(): void; onUnconfirmed?(): void; surface?: 'composer' | 'settings'
}) {
  const t = useUiText()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ error?: boolean; text: string } | null>(null)
  const pending = useRef(false)
  const runtime = agent.runtimeConfiguration
  const selection = runtime?.model
  const explicit = isExplicitModel(selection, runtime?.adapterKind) ? selection : null
  const models = modelChoices(catalog.models, runtime?.adapterKind)
  const selected = explicit && models.find(row => row.id === explicit.modelId && (runtime?.adapterKind === 'deepseek-harness'
    ? (sourceOf(row) ?? 'native') === (explicit.dshSource ?? 'native') : !explicit.dshSource || sourceOf(row) === explicit.dshSource))
  const effectiveModel = explicit ? selected : defaultModel(catalog.models, models)
  const label = effectiveModel ? [modelDisplayName(effectiveModel, runtime?.adapterKind), modelSourceLabel(effectiveModel, models, runtime?.adapterKind)].filter(Boolean).join(' · ') : modelShortName(explicit ?? undefined, runtime?.adapterKind) ?? t('引擎默认')
  const target = t('模型') + ' · ' + label + (!explicit && effectiveModel ? ' · ' + t('跟随引擎默认') : '')
  const [menu, setMenu] = useState<'model' | 'access' | null>(null)
  const access = permissions?.modeStatus && permissions.setMode ? permissions : null
  const { bindItem } = useSortableList({
    ids: [], disabled: !access, onReorder: () => {}, longPressMs: 450,
    onLongPressMenu: () => setMenu('access')
  })
  const press = bindItem('engine')
  const thinkingOptions = (row?: ModelDescriptor | null) =>
    row?.options.filter(option => option.values.length && /think|reason|effort|思考|推理/i.test(option.key + ' ' + option.label)) ?? []
  const thinking = thinkingOptions(effectiveModel)
  const disabled = busy || !runtime || catalog.status !== 'ready'

  const optionValue = (opt: ModelDescriptor['options'][number]) => explicit?.options[opt.key] ?? opt.defaultValue
  const displayLevel = (level: { value: string; label: string }) => t(thinkingLevelName(level))
  const menuValues = (option: ModelDescriptor['options'][number]) => thinkingLevelValues(effectiveModel, runtime?.adapterKind, option)
  const first = thinking[0], selectedValue = first ? optionValue(first) : undefined
  const explicitValue = first ? explicit?.options[first.key] : undefined
  const current = first ? menuValues(first).find(level => level.value === selectedValue) : undefined
  // Only a real saved explicit value is retained as the old selection; a stale catalog
  // defaultValue is not user intent and must not look supported or remapped.
  const retained = !current && typeof explicitValue === 'string' && explicitValue ? { value: explicitValue, label: explicitValue } : undefined
  // A value still present in the raw runtime catalog but hidden from the new menu remains runnable;
  // only a value gone from the runtime catalog is actually unavailable.
  const legacyRetained = retained && Boolean(first?.values.some(level => level.value === retained.value))
  const retainedHint = retained
    ? legacyRetained ? t('{0} · {1}', t('已保存'), t('可用')) : t('{0} · {1}', t('已保存'), t('当前不可用'))
    : ''
  const shownLevel = current ?? retained
  const unavailable = disabled || !thinking.length || Boolean(explicit && !selected)
  const hint = explicit && !selected ? t('已选模型 {0} 不在当前列表里，不会自动切换', label)
    : !runtime ? t('请先为助手设置引擎') : catalog.status === 'loading' ? t('正在读取模型目录…')
    : catalog.status === 'error' ? t('模型目录暂不可用') : !thinking.length ? t('当前模型不支持调节思考等级') : retained ? retainedHint : t('思考档位')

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
      onUnconfirmed?.()
      setNotice({ error: true, text: cause instanceof Error ? cause.message : t('模型保存失败，请重试') })
    } finally { pending.current = false; setBusy(false) }
  }

  const feedback = busy ? <small role="status">{t('正在保存模型…')}</small> : notice && <small role={notice.error ? 'alert' : 'status'}>{notice.text}</small>

  return <><Menu.Root open={menu !== null} onOpenChange={open => setMenu(current => open ? current ?? 'model' : null)}>
    <Menu.Trigger asChild><button type="button" className="ln-action ln-composer-picker is-model" data-testid={surface === 'settings' ? 'settings-model' : 'composer-model'}
      aria-label={target} title={access ? target + ' · ' + t('右键或长按设置助手权限') : target}
      aria-keyshortcuts={access ? 'Shift+F10' : undefined} {...press}
      onContextMenu={event => { if (access) event.stopPropagation(); press.onContextMenu?.(event) }}
      onKeyDown={event => {
        if (access && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
          event.preventDefault(); event.stopPropagation(); setMenu('access')
        }
      }}
      onPointerDown={event => {
        press.onPointerDown(event)
        // Defer Radix's touch opening until click; a long press consumes that click.
        if (access && (event.pointerType === 'touch' || event.pointerType === 'pen')) event.preventDefault()
      }}
      onClick={event => { if (event.button === 0 && !event.ctrlKey) setMenu(current => current ?? 'model') }}>
      <span className="ln-composer-picker-label">{label}</span><Icon name="sparkle" size={16}/>
    </button></Menu.Trigger><Menu.Portal><div className="ln-portal" data-theme={theme}>
    <Menu.Content className="ln-choice-menu" side="top" align="start" sideOffset={6} collisionPadding={8} aria-labelledby={undefined}
      aria-label={menu === 'access' ? t('助手操作模式') : t('模型')} style={{ maxWidth: 'calc(100vw - 16px)', maxHeight: 'var(--radix-dropdown-menu-content-available-height)', overflowY: 'auto' }}>
      {menu === 'access' ? access && <>
        <Menu.Label>{t('助手操作模式')}</Menu.Label>
        <FullPermissionToggle key={agent.agentId} port={access} agentId={agent.agentId}/>
      </> : <>
      <Menu.Label>{t('模型')}</Menu.Label>
      {!runtime ? <small>{t('请先为助手设置引擎')}</small> : catalog.status === 'loading' ? <small>{t('正在读取模型目录…')}</small>
        : catalog.status === 'error' ? <><small>{catalog.error || t('模型目录暂不可用')}</small><Menu.Item className="ln-choice-item" onSelect={event => { event.preventDefault(); onRetry() }}>{t('重新读取')}</Menu.Item></>
        : <><Menu.RadioGroup value={explicit ? (selected ? modelMenuValue(selected) : '__missing') : '__default'}>
          <Menu.RadioItem className="ln-choice-item" value="__default" disabled={disabled} onSelect={event => {
            event.preventDefault(); if (selection && selection.mode !== 'runtime_default') void save({ mode: 'runtime_default' })
          }}><strong>{t('跟随引擎默认')}</strong><Menu.ItemIndicator className="ln-choice-check"><Icon name="check" size={14}/></Menu.ItemIndicator></Menu.RadioItem>
          {models.map(row => {
            const source = modelSourceLabel(row, models, runtime?.adapterKind)
            return <Menu.RadioItem className="ln-choice-item" key={modelMenuValue(row)} value={modelMenuValue(row)} disabled={disabled}
            onSelect={event => {
              event.preventDefault(); if (selected === row) return
              void save(explicitModelSelection(row, runtime?.adapterKind))
            }}><span><strong>{modelDisplayName(row, runtime?.adapterKind)}</strong>{source && <small>{source}</small>}</span>
            <Menu.ItemIndicator className="ln-choice-check"><Icon name="check" size={14}/></Menu.ItemIndicator></Menu.RadioItem>})}
        </Menu.RadioGroup>
        {explicit && !selected && <small>{hint}</small>}
        </>}
      {feedback}
      </>}
    </Menu.Content></div></Menu.Portal></Menu.Root>
    <Menu.Root><Menu.Trigger asChild><button type="button" className="ln-action ln-composer-picker" data-testid={surface === 'settings' ? 'settings-thinking' : 'composer-thinking'}
      disabled={unavailable} title={hint}>
      <span className="ln-composer-picker-label">{shownLevel && !(explicit && !selected) ? t('思考：{0}', displayLevel(shownLevel)) : t('思考')}</span><Icon name="bulb" size={16}/>
    </button></Menu.Trigger><Menu.Portal><div className="ln-portal" data-theme={theme}>
      <Menu.Content className="ln-choice-menu" side="top" align="end" sideOffset={6} collisionPadding={8}
        aria-label={t('思考档位')} style={{ maxWidth: 'calc(100vw - 16px)', maxHeight: 'var(--radix-dropdown-menu-content-available-height)', overflowY: 'auto' }}>
        {thinking.map(option => <div key={option.key}><Menu.Label>{thinking.length === 1 ? t('思考档位') : option.label}</Menu.Label>
          <Menu.RadioGroup aria-label={option.label} value={String(optionValue(option) ?? '')}>
            {menuValues(option).map(level => <Menu.RadioItem key={level.value} value={level.value} disabled={unavailable} className="ln-choice-item" onSelect={event => {
              event.preventDefault()
              if (!effectiveModel || (explicit && level.value === optionValue(option))) return
              const base = explicit ?? explicitModelSelection(effectiveModel, runtime?.adapterKind)
              void save({ ...base, options: { ...base.options, [option.key]: level.value } })
            }}>{displayLevel(level)}<Menu.ItemIndicator><Icon name="check" size={12}/></Menu.ItemIndicator></Menu.RadioItem>)}
          </Menu.RadioGroup></div>)}
        {retained && <small role="status">{retainedHint}</small>}
        {feedback}
      </Menu.Content></div></Menu.Portal></Menu.Root></>
}
