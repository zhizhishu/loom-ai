import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import * as Menu from '@radix-ui/react-dropdown-menu'
import type { AgentProfile, MemberRuntimeConfiguration, ModelDescriptor, ModelSelection } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { useUiText } from '../interface-language'
import { AssistantRuntimeReviewRequired, readAssistant, saveAssistantRuntime } from './assistant-service'
import { settingsPortKey } from './settings-navigation'
import { Icon } from './icons'
import { useSortableList } from './useSortableList'
import { FullPermissionToggle } from './FullPermissionToggle'
import type { ComputerAgentPort } from './host-services'
import { defaultModel, isExplicitModel, modelChoices, modelDisplayName, modelRouteSource, modelShortName, modelSourceLabel } from './composer-model-label'

export type ComposerModelCatalog = { status: 'loading' | 'error' | 'ready'; models: readonly ModelDescriptor[]; error?: string }
export type RuntimeSaved = (agentId: string, runtime: MemberRuntimeConfiguration, version: number) => Promise<void>

function sourceOf(model: ModelDescriptor) {
  const value = model.runtimeMetadata?.dshSource
  return value === 'web' || value === 'native' ? value : undefined
}
export function modelMenuValue(model: ModelDescriptor) {
  return JSON.stringify([model.id, sourceOf(model) ?? null])
}

// Plain provider/model and DSH pairs already contain their source. Pi encodes both
// fields in a query string: match decoded names too, without changing the saved ID.
function modelMatches(row: ModelDescriptor, needle: string) {
  const pi = row.id.startsWith('pi://model?') ? new URLSearchParams(row.id.slice('pi://model?'.length)) : null
  return [row.displayName, row.id, sourceOf(row), row.runtimeMetadata?.provider, pi?.get('provider'), pi?.get('id')]
    .some(value => typeof value === 'string' && value.normalize('NFKC').toLowerCase().includes(needle))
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

type PickerProps = {
  client: ThreadClient; agent: AgentProfile; permissions?: ComputerAgentPort | null; catalog: ComposerModelCatalog
  theme?: 'day' | 'night'; menuSide?: 'top' | 'bottom'; onSaved: RuntimeSaved; onRetry(): void; onUnconfirmed?(): void; surface?: 'composer' | 'settings'
}

export function ComposerModelPicker(props: PickerProps) {
  // A → B → A on the same client must not revive the first A's menu or pending callbacks.
  const key = JSON.stringify([settingsPortKey(props.client), props.agent.agentId, props.agent.runtimeConfiguration?.adapterKind, props.surface])
  return <ModelPicker key={key} {...props}/>
}

type Review = {
  reason: AssistantRuntimeReviewRequired['reason'] | 'refresh'
  version: number; intent: string; read?: 'ready' | 'failed'
}
type Operation = { version: number; intent?: string }

function ModelPicker({ client, agent: profile, permissions, catalog, theme = 'day', menuSide = 'top', onSaved, onRetry, onUnconfirmed, surface = 'composer' }: PickerProps) {
  const t = useUiText()
  const [busy, setBusy] = useState<'save' | 'read' | null>(null)
  const [notice, setNotice] = useState<{ version: number; error?: boolean; text: string } | null>(null)
  const [review, setReview] = useState<Review | null>(null)
  // A roster at the receipt version outranks our local projection. A direct read can also
  // confirm an unchanged version after a lost receipt.
  const [snapshot, setSnapshot] = useState<{ agent: AgentProfile; source: 'receipt' | 'read' } | null>(null)
  const agent = snapshot && (snapshot.agent.version > profile.version || (snapshot.source === 'read' && snapshot.agent.version === profile.version))
    ? snapshot.agent : profile
  const pending = useRef<Operation | null>(null)
  useLayoutEffect(() => () => { pending.current = null }, [])
  useLayoutEffect(() => {
    const operation = pending.current
    if (!operation || operation.version === agent.version) return
    pending.current = null; setBusy(null)
    if (operation.intent) setReview({ reason: 'unconfirmed', intent: operation.intent, version: operation.version })
  }, [agent.version])

  const runtime = agent.runtimeConfiguration
  const selection = runtime?.model
  const models = modelChoices(catalog.models, runtime?.adapterKind)
  function modelInfo(value?: ModelSelection) {
    const explicit = isExplicitModel(value, runtime?.adapterKind) ? value : null
    const selected = explicit && models.find(row => row.id === explicit.modelId && (runtime?.adapterKind === 'deepseek-harness'
      ? (sourceOf(row) ?? 'native') === (explicit.dshSource ?? 'native') : !explicit.dshSource || sourceOf(row) === explicit.dshSource))
    const effectiveModel = explicit ? selected : defaultModel(catalog.models, models)
    const shortLabel = effectiveModel ? modelDisplayName(effectiveModel, runtime?.adapterKind)
      : explicit ? modelShortName(explicit, runtime?.adapterKind) ?? t('当前不可用') : t('引擎默认')
    const source = effectiveModel
      ? modelSourceLabel(effectiveModel, models, runtime?.adapterKind) || (surface === 'composer' ? modelRouteSource(effectiveModel, runtime?.adapterKind) : '')
      : explicit?.dshSource
    return { explicit, selected, effectiveModel, shortLabel, label: [shortLabel, source].filter(Boolean).join(' · ') }
  }
  const { explicit, selected, effectiveModel, shortLabel, label } = modelInfo(selection)
  const target = t('模型') + ' · ' + label + (!explicit && effectiveModel ? ' · ' + t('跟随引擎默认') : '')
  const [menu, setMenu] = useState<'model' | 'access' | 'thinking' | null>(null)
  const [filter, setFilter] = useState('')
  const composing = useRef(false)
  const filterable = catalog.status === 'ready' && models.length >= 6
  const needle = filterable ? filter.normalize('NFKC').trim().toLowerCase() : ''
  const visibleModels = needle ? models.filter(row => modelMatches(row, needle)) : models
  useEffect(() => {
    if (menu !== 'model' || !filterable) { setFilter(''); composing.current = false }
  }, [menu, filterable])
  const access = permissions?.modeStatus && permissions.setMode ? permissions : null
  const { bindItem } = useSortableList({
    ids: [], disabled: !access, onReorder: () => {}, longPressMs: 450,
    onLongPressMenu: () => setMenu('access')
  })
  const press = bindItem('engine')
  const thinkingOptions = (row?: ModelDescriptor | null) =>
    row?.options.filter(option => option.values.length && /think|reason|effort|思考|推理/i.test(option.key + ' ' + option.label)) ?? []
  const thinking = thinkingOptions(effectiveModel)
  // The normal roster refresh can supply the newer full profile before a manual read is needed.
  const reviewed = review && (review.read === 'ready' || agent.version > review.version)
  const disabled = !!busy || !runtime || catalog.status !== 'ready' || (!!review && !reviewed)

  const handleFilterKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    // Keep text editing out of Radix typeahead. Radix handles Escape on document capture.
    if (event.key !== 'Tab') event.stopPropagation()
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') event.preventDefault()
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const rows = event.currentTarget.closest('[role="menu"]')?.querySelectorAll<HTMLElement>('[role="menuitemradio"]:not([data-disabled])')
    if (!rows?.length) return
    // Enter the filtered results directly; the default remains reachable by ArrowUp.
    const first = needle && rows.length > 1 ? 1 : 0
    rows[event.key === 'ArrowDown' ? first : rows.length - 1]?.focus()
  }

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
  const hint = catalog.status === 'error' && catalog.error ? catalog.error
    : explicit && !selected ? t('已选模型 {0} 不在当前列表里，不会自动切换', label)
    : !runtime ? t('请先为助手设置引擎') : catalog.status === 'loading' ? t('正在读取模型目录…')
    : catalog.status === 'error' ? t('模型目录暂不可用') : !thinking.length ? t('当前模型不支持调节思考等级') : retained ? retainedHint : t('思考档位')

  // Retain a display-only intent, never a command that could replay an old persona or permission set.
  function describe(value: ModelSelection) {
    const info = modelInfo(value)
    const options = thinkingOptions(info.effectiveModel)
    const levels = options.map(option => {
      const saved = info.explicit?.options[option.key]
      const level = thinkingLevelValues(info.effectiveModel, runtime?.adapterKind, option).find(row => row.value === (saved ?? option.defaultValue))
      const text = level ? displayLevel(level) : typeof saved === 'string' ? displayLevel({ value: saved, label: saved }) : null
      return text && (options.length === 1 ? t('思考：{0}', text) : `${option.label}：${text}`)
    })
    return [!info.explicit && t('跟随引擎默认'), (info.explicit || info.effectiveModel) && info.label, ...levels].filter(Boolean).join(' · ')
  }

  function finish(operation: Operation) {
    if (pending.current !== operation) return
    pending.current = null; setBusy(null)
  }

  async function save(model: ModelSelection) {
    if (!runtime || disabled || pending.current) return
    const intent = surface === 'settings' ? describe(model) : ''
    const operation: Operation = { version: agent.version, intent }
    pending.current = operation; setBusy('save'); setNotice(null); setReview(null)
    try {
      const choice = { ...runtime, model }
      const { version } = await saveAssistantRuntime({ client, agent, choice })
      if (pending.current !== operation) return
      operation.version = version; delete operation.intent
      if (surface === 'settings') setSnapshot({ source: 'receipt', agent: { ...agent, version, runtimeConfiguration: choice } })
      try {
        await onSaved(agent.agentId, choice, version)
        if (pending.current === operation) setNotice({ version, text: t('已保存，下次运行生效') })
      } catch (cause) {
        if (pending.current !== operation) return
        if (surface === 'settings') setReview({ reason: 'refresh', version, intent })
        else setNotice({ version, error: true, text: [t('模型已保存，刷新助手资料失败'), cause instanceof Error ? cause.message : ''].filter(Boolean).join('：') })
      }
    } catch (cause) {
      if (pending.current !== operation) return
      if (surface === 'settings' && cause instanceof AssistantRuntimeReviewRequired) {
        setReview({ reason: cause.reason, version: agent.version, intent })
      } else setNotice({ version: agent.version, error: true, text: cause instanceof Error ? cause.message : t('模型保存失败，请重试') })
      onUnconfirmed?.()
    } finally { finish(operation) }
  }

  async function reread() {
    if (!review || pending.current) return
    const operation = { version: agent.version }
    pending.current = operation; setBusy('read')
    try {
      const next = await readAssistant(client, agent.agentId)
      if (pending.current !== operation) return
      const config = next.runtimeConfiguration
      const model = config?.model
      if (!Number.isSafeInteger(next.version) || next.version < agent.version || (review.reason === 'conflict' && next.version <= review.version)
        || next.presence === 'removed' || next.removedAt !== null || next.executionAvailability?.location === 'remote'
        || !config || config.adapterKind !== runtime?.adapterKind || config.permissions?.adapterKind !== config.adapterKind
        || !config.permissions.values || !Number.isSafeInteger(config.permissions.schemaVersion)
        || !(model?.mode === 'runtime_default' || (model?.mode === 'explicit' && typeof model.modelId === 'string' && model.options))) {
        setReview({ ...review, read: 'failed' }); return
      }
      setSnapshot({ source: 'read', agent: next })
      if (review.reason === 'refresh') {
        setReview(null); setNotice({ version: next.version, text: t('已重新读取助手资料') })
      } else setReview({ ...review, read: 'ready' })
      if (next.version > profile.version && review.reason !== 'refresh') onUnconfirmed?.()
    } catch {
      if (pending.current === operation) setReview({ ...review, read: 'failed' })
    } finally { finish(operation) }
  }

  // Adapted from rokbot packages/web-ui/src/components/common/HostModelPicker.tsx: keep the
  // confirmed row selected and place pending feedback/actions outside the option list.
  // Copyright (c) 2026 rokbot contributors (MIT).
  const reviewAction = reviewed ? t('保留当前值') : t('重新读取助手')
  const resolveReview = () => { if (reviewed) setReview(null); else void reread() }
  const reviewPanel = review && selection && <div className="ln-form-message is-error" style={{ maxWidth: '24rem', flexBasis: '100%' }}>
    <div role="alert">
      <strong>{review.reason === 'refresh' ? t('模型已保存，刷新助手资料失败') : review.reason === 'conflict' ? t('助手配置已变更，本次未保存') : t('模型保存结果未确认')}</strong>
      {review.reason !== 'refresh' && <div>{t('你的选择：{0}', review.intent)}</div>}
      <div>{t('已知当前值：{0}', describe(selection))}</div>
      {busy === 'read' ? t('正在读取助手资料…') : reviewed ? t('如需更改，请重新选择。') : review.read === 'failed' ? t('未能读回最新配置，请重试。') : review.reason !== 'refresh' && t('请先重新读取助手，再手动重选。')}
    </div>
    {menu ? <Menu.Item className="ln-choice-item" disabled={!!busy} onSelect={event => { event.preventDefault(); resolveReview() }}>{reviewAction}</Menu.Item>
      : <button type="button" className="ln-action" disabled={!!busy} onClick={resolveReview}>{reviewAction}</button>}
  </div>
  const feedback = busy === 'save' ? <small role="status">{t('正在保存模型…')}</small> : notice && notice.version >= agent.version && <small role={notice.error ? 'alert' : 'status'}>{notice.text}</small>

  return <><Menu.Root open={menu === 'model' || menu === 'access'} onOpenChange={open => setMenu(current => open ? current ?? 'model' : null)}>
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
      <span className="ln-composer-picker-label">{surface === 'composer' ? shortLabel : label}</span><Icon name={surface === 'composer' ? 'down' : 'sparkle'} size={14}/>
    </button></Menu.Trigger><Menu.Portal><div className="ln-portal" data-theme={theme}>
    <Menu.Content className="ln-choice-menu" side={menuSide} align="start" sideOffset={6} collisionPadding={8} aria-labelledby={undefined}
      aria-label={menu === 'access' ? t('助手操作模式') : t('模型')} style={{ maxWidth: 'calc(100vw - 16px)', maxHeight: 'var(--radix-dropdown-menu-content-available-height)', overflowY: 'auto' }}
      onEscapeKeyDown={event => {
        if (composing.current || event.isComposing || event.keyCode === 229) event.preventDefault()
      }}>
      {menu === 'access' ? access && <>
        <Menu.Label>{t('助手操作模式')}</Menu.Label>
        <FullPermissionToggle key={agent.agentId} port={access} agentId={agent.agentId}/>
      </> : <>
      <Menu.Label>{t('模型')}</Menu.Label>
      {reviewPanel}
      {!runtime ? <small>{t('请先为助手设置引擎')}</small> : catalog.status === 'loading' ? <small>{t('正在读取模型目录…')}</small>
        : catalog.status === 'error' ? <><small>{catalog.error || t('模型目录暂不可用')}</small><Menu.Item className="ln-choice-item" onSelect={event => { event.preventDefault(); onRetry() }}>{t('重新读取')}</Menu.Item></>
        : <>{filterable && <label className="ln-cap-search" style={{ margin: '4px 0 6px', padding: '4px 6px', gap: 6 }}>
          <Icon name="search" size={14}/>
          <input type="search" autoFocus
            aria-label={t('搜索模型或输入 ID')} placeholder={t('搜索模型或输入 ID…')}
            autoComplete="off" spellCheck={false}
            onChange={event => { if (!composing.current) setFilter(event.target.value) }}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={event => { composing.current = false; setFilter(event.currentTarget.value) }}
            onKeyDown={handleFilterKeyDown}
            onBlur={event => { composing.current = false; setFilter(event.currentTarget.value) }}/>
        </label>}
        <Menu.RadioGroup value={explicit ? (selected ? modelMenuValue(selected) : '__missing') : '__default'}>
          <Menu.RadioItem className="ln-choice-item" value="__default" disabled={disabled} onSelect={event => {
            event.preventDefault(); if (selection && selection.mode !== 'runtime_default') void save({ mode: 'runtime_default' })
          }}><strong>{t('跟随引擎默认')}</strong><Menu.ItemIndicator className="ln-choice-check"><Icon name="check" size={14}/></Menu.ItemIndicator></Menu.RadioItem>
          {visibleModels.map(row => {
            const source = modelSourceLabel(row, models, runtime?.adapterKind)
            return <Menu.RadioItem className="ln-choice-item" key={modelMenuValue(row)} value={modelMenuValue(row)} disabled={disabled}
            onSelect={event => {
              event.preventDefault(); if (selected === row) return
              void save(explicitModelSelection(row, runtime?.adapterKind))
            }}><span><strong>{modelDisplayName(row, runtime?.adapterKind)}</strong>{source && <small>{source}</small>}</span>
            <Menu.ItemIndicator className="ln-choice-check"><Icon name="check" size={14}/></Menu.ItemIndicator></Menu.RadioItem>})}
        </Menu.RadioGroup>
        {filterable && needle && !visibleModels.length && <small role="status">{t('没有匹配的模型，请尝试其他名称或 ID。')}</small>}
        {explicit && !selected && <small>{hint}</small>}
        </>}
      {feedback}
      </>}
    </Menu.Content></div></Menu.Portal></Menu.Root>
    <Menu.Root open={menu === 'thinking'} onOpenChange={open => setMenu(open ? 'thinking' : null)}><Menu.Trigger asChild><button type="button" className="ln-action ln-composer-picker" data-testid={surface === 'settings' ? 'settings-thinking' : 'composer-thinking'}
      disabled={unavailable} title={hint}>
      <span className="ln-composer-picker-label">{shownLevel && !(explicit && !selected) ? t('思考：{0}', displayLevel(shownLevel)) : t('思考')}</span><Icon name="bulb" size={16}/>
    </button></Menu.Trigger><Menu.Portal><div className="ln-portal" data-theme={theme}>
      <Menu.Content className="ln-choice-menu" side={menuSide} align="end" sideOffset={6} collisionPadding={8}
        aria-label={t('思考档位')} style={{ maxWidth: 'calc(100vw - 16px)', maxHeight: 'var(--radix-dropdown-menu-content-available-height)', overflowY: 'auto' }}>
        {reviewPanel}
        {thinking.map(option => <div key={option.key}><Menu.Label>{thinking.length === 1 ? t('思考档位') : option.label}</Menu.Label>
          <Menu.RadioGroup aria-label={option.label} value={String(optionValue(option) ?? '')}>
            {menuValues(option).map(level => <Menu.RadioItem key={level.value} value={level.value} disabled={unavailable} className="ln-choice-item" onSelect={event => {
              event.preventDefault()
              if (!effectiveModel || (explicit && level.value === optionValue(option))) return
              const base = explicit ?? explicitModelSelection(effectiveModel, runtime?.adapterKind)
              void save({ ...base, options: { ...base.options, [option.key]: level.value } })
            }}>{displayLevel(level)}<Menu.ItemIndicator><Icon name="check" size={12}/></Menu.ItemIndicator></Menu.RadioItem>)}
          </Menu.RadioGroup></div>)}
        {retained && !review && <small role="status">{retainedHint}</small>}
        {feedback}
      </Menu.Content></div></Menu.Portal></Menu.Root>
    {!menu && reviewPanel}</>
}
