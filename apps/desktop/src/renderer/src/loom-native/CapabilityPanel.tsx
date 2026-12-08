import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentRunDiagnosticView, McpExposureEntry, RuntimeInputDeliveryView, SkillExposureEntry } from '@contracts'
import type { AgentProfile } from './types'
import type { ThreadClient } from '../camp-client'
import {
  conflictTools, highRiskToConfirm, hookDefinitionMissing, hookReviewSnapshot, itemKey, matchesQuery,
  pendingHookReview, sameSelection, selectRefusal, selectionCounts, selectionsOf,
  toggleWouldConflict, type CapabilityCatalog, type CapabilityItem, type CapabilityKind,
  type HookReviewSnapshot, type SelectionRefusal
} from '../member-catalog-model'
import { createCapabilityPort } from './capability-service'
import { FormMessage, SurfaceDialog } from './Controls'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { Icon, type IconName } from './icons'
import { HookScopeSummary } from './HookScopeSummary'
import { UiText, uiAttribute } from '../interface-language'

const categories: { kind: CapabilityKind; label: string; icon: IconName; help: string }[] = [
  { kind: 'skill', label: 'Skills', icon: 'bulb', help: '选择这个助手可以按需使用的工作方法。' },
  { kind: 'mcp', label: 'MCP', icon: 'globe', help: '选择工具连接。账号授权和连接状态独立管理。' },
  { kind: 'rule', label: '规则', icon: 'file', help: '让助手遵守项目约定，不替代系统权限。' },
  { kind: 'hook', label: 'Hooks', icon: 'branch', help: '在运行的特定时机执行；启用前确认内容和范围。' }
]

const HOOK_SCOPE_MESSAGE = '当前运行范围没有可审阅的 Hook 定义，暂不能启用'

/** 本地拒绝的文案。原因不同，说法就不同，不自称“永不支持”。 */
export function refusalMessage(refusal: SelectionRefusal): string {
  if (refusal === 'source') return '这个能力的来源当前不可用，请先重新读取。'
  if (refusal === 'hook-scope') return HOOK_SCOPE_MESSAGE
  return ''
}

/** 一行 hook 在列表里的真实状态：缺定义时只说明现在不能启用，不宣布永久不支持。 */
export function hookScopeHint(item: Pick<CapabilityItem, 'kind' | 'hookDefinition' | 'selected'>): string {
  if (item.kind !== 'hook' || !hookDefinitionMissing(item)) return ''
  return item.selected
    ? '当前运行范围没有可执行的 Hook 配置；可取消选择'
    : HOOK_SCOPE_MESSAGE
}

/**
 * 本次运行的交付证据。只由某一个 Run 的回执生成，绝不跨 Run 复用：旧 Run、清单摘要、
 * 下次运行的预览都不能证明这一次真的交付了什么。每执行一份快照的表达参考
 * mikka-current lib/agent-kit/definition.ts:79-91 与 store.ts:138-144（MIT）。
 */
export type RunDeliveryEvidence = {
  /** 这份证据属于哪位助手；界面只认这个 agent，不拿别人的 Run 顶。 */
  agentId?: string
  /** 证据属于哪一个 Run。界面只显示这个 id，不猜「最近一次」。 */
  agentRunId: string
  status: AgentRunDiagnosticView['status']
  /** 该 Run 诊断里的运行输入清单摘要（AgentRunDiagnosticView.contextManifest）。 */
  manifest: AgentRunDiagnosticView['contextManifest']
  /** 运行端是否真的收下这份输入。null 是「回执没记」，不是「没交付」。 */
  delivery: RuntimeInputDeliveryView['status'] | null
  /** 同一份清单的逐项明细。缺了只说整份清单，不冒充逐项已加载。 */
  skills?: readonly SkillExposureEntry[] | null
  mcp?: readonly McpExposureEntry[] | null
}

export type DeliveryProofState = 'unread' | 'delivered' | 'not-delivered' | 'unproven'
export type DeliveryProof = { state: DeliveryProofState; headline: string; detail: string }

const deliveryProof = (state: DeliveryProofState, headline: string, detail: string): DeliveryProof => ({ state, headline, detail })
const shortRunId = (value: string) => value.slice(0, 8)
const shortDigest = (value: string) => `${value.slice(0, 12)}…`
const listed = (values: readonly string[]) => values.length > 3 ? `${values.slice(0, 3).join('、')} 等 ${values.length} 项` : values.join('、')

/** MCP 里每个状态都有各自的原因，不笼统说「不可用」；ready 只表示配置交付，不是已连接。 */
const MCP_STATE: Record<McpExposureEntry['status'], string> = {
  ready: '配置已交付',
  skipped_native_name_conflict: '同名原生工具优先',
  disabled: '已停用',
  unassigned: '未分配给这个助手',
  adapter_unsupported: '当前引擎不支持',
  missing_environment: '缺少运行环境',
  invalid: '配置无效'
}

/**
 * 四态证明：已保存、下次准备都不算数。只有这次 Run 的回执能说「交付/加载」；
 * 证据不够时一律 unproven，绝不把摘要或预览冒充成已加载。
 */
export function capabilityDeliveryProof(kind: CapabilityKind, evidence: RunDeliveryEvidence | null): DeliveryProof {
  if (!evidence) return deliveryProof('unread', '本次运行还没有可读的交付回执', '已保存、清单和下次运行的配置都不等于这次真的加载了。')
  if (evidence.status === 'failed') return deliveryProof('not-delivered', '这次运行失败，不计为已生效', '失败运行的输入清单不当作交付证据。')
  if (evidence.status === 'cancelled') return deliveryProof('not-delivered', '这次运行已取消，不计为已生效', '取消的运行没有交付结果。')
  if (evidence.status === 'queued') return deliveryProof('unproven', '这次运行还没开始', '排队中没有交付记录，不能说明任何能力已加载。')
  // delivery 只影响「送没送到」，与运行是否成功分开说。
  if (evidence.delivery === 'not_accepted') return deliveryProof('not-delivered', '运行端没有接受这次输入', '回执是 not_accepted：这次就是没送到，不是「下次再说」。')
  if (evidence.delivery === 'prepared') return deliveryProof('unproven', '输入已准备好，运行端还没确认收到', 'prepared 只是准备好，不能算交付。')
  if (evidence.delivery === 'delivery_unknown') return deliveryProof('unproven', '是否收到这份输入还没确认', 'delivery_unknown 是「不知道」，不是「没交付」。')
  if (evidence.delivery === null) return deliveryProof('unproven', '回执没有记录这份输入的交付状态', '缺交付状态只能说不知道，不当作已加载。')
  if (kind === 'skill') {
    const entries = evidence.skills ?? []
    const ready = entries.filter(entry => entry.status === 'ready')
    const rest = entries.filter(entry => entry.status !== 'ready')
    if (ready.length) {
      return deliveryProof('delivered', `这次运行交付了 ${ready.length} 项技能`,
        rest.length ? `另有 ${rest.length} 项没有 ready：${listed(rest.map(entry => `${entry.name}（${entry.status}）`))}` : '回执里每一项技能都是 ready。')
    }
    if (entries.length) return deliveryProof('not-delivered', `这次运行里 ${entries.length} 项技能都没有 ready`, listed(entries.map(entry => `${entry.name}（${entry.status}）`)))
    if (evidence.manifest.skillExposureDigest) {
      return deliveryProof('unproven', '只读到技能清单摘要，没有逐项明细',
        `清单摘要 ${shortDigest(evidence.manifest.skillExposureDigest)} 只证明这次带了哪份清单，不能证明某个技能被加载。`)
    }
    return deliveryProof('not-delivered', '这次运行没有技能清单', '回执里没有技能暴露摘要，选中的技能没有进入这次交付。')
  }
  if (kind === 'mcp') {
    const entries = evidence.mcp ?? []
    const ready = entries.filter(entry => entry.status === 'ready')
    const rest = entries.filter(entry => entry.status !== 'ready')
    if (ready.length) {
      return deliveryProof('delivered', `这次运行交付了 ${ready.length} 个 MCP 连接配置`,
        rest.length ? `仅配置交付，不代表已连接；另有 ${rest.length} 个没有交付：${listed(rest.map(entry => `${entry.name}（${MCP_STATE[entry.status]}）`))}` : '仅配置交付，不代表已连接；回执里每个连接都是配置已交付。')
    }
    if (entries.length) return deliveryProof('not-delivered', '这次运行的 MCP 连接都没有交付配置', listed(entries.map(entry => `${entry.name}（${MCP_STATE[entry.status]}）`)))
    if (evidence.manifest.mcpExposureDigest || evidence.manifest.mcpProjectionDigest) {
      return deliveryProof('unproven', '只读到 MCP 清单摘要，没有逐项明细', '摘要只证明这次带了 MCP 清单，不能证明某个连接可用。')
    }
    return deliveryProof('not-delivered', '这次运行没有 MCP 清单', '回执里没有 MCP 投影摘要。')
  }
  if (kind === 'rule') {
    const mode = evidence.manifest.charterDeliveryMode
    if (!mode) {
      return evidence.manifest.renderedPayloadDigest
        ? deliveryProof('unproven', '只读到渲染摘要，没有规则交付通道', '摘要不能说明这份工作约定是怎么送到运行端的。')
        : deliveryProof('not-delivered', '这次运行没有规则交付记录', '回执里既没有引导交付方式，也没有渲染摘要。')
    }
    return deliveryProof('delivered', '这次运行已交付引导通道（charter）',
      `${mode === 'native_append' ? '原生追加' : '第一段输入'}已在回执里；这只证明 charter 通道到了运行端，不是逐条规则的交付清单。`)
  }
  // Hook 在运行清单里没有自己的交付通道，所以它永远只能停留在 unproven。
  return deliveryProof('unproven', '这次运行的回执不记录 Hook 是否加载', '没有逐条 Hook 的交付证据；勾选、清单摘要和预览都不能当作它已经加载或执行。')
}

/** 本次运行的一行证明。运行 id 只写这一份回执的 id，不用别的 Run 顶替。 */
export function RunDeliveryLine({ kind, evidence }: { kind: CapabilityKind; evidence: RunDeliveryEvidence | null }) {
  const result = capabilityDeliveryProof(kind, evidence)
  const icon: IconName = result.state === 'delivered' ? 'check' : result.state === 'not-delivered' ? 'blocked' : 'clock'
  return <div className={`ln-cap-state ${result.state === 'delivered' ? 'is-saved' : ''}`} data-capability-delivery={result.state}>
    <Icon name={icon} size={13}/><span>{result.headline}{evidence && <small title={evidence.agentRunId}> · 运行 {shortRunId(evidence.agentRunId)}</small>}<br/><small>{result.detail}</small></span>
  </div>
}

/**
 * 一行能力。开关和行文用同一道门禁：只有 off → on 会被拦，已勾上的永远能取消。
 */
export function CapabilityRow({ item, icon, saving, refusal, onToggle }: {
  item: CapabilityItem; icon: IconName; saving: boolean; refusal: SelectionRefusal; onToggle(): void
}) {
  const hint = hookScopeHint(item)
  const blocked = refusal !== ''
  return <article className="ln-cap-item" data-capability-kind={item.kind}>
    <div className="ln-cap-main"><span className="ln-cap-item-icon"><Icon name={icon} size={17}/></span>
      <div className="ln-cap-copy"><strong>{item.name}</strong>{item.note && <p>{item.note}</p>}<p className="ln-cap-source">{item.source}{item.origin === 'inherited' ? ' · 继承' : ''}{item.risk === 'high' ? ' · 需要授权' : ''}</p></div>
      <button type="button" className="ln-toggle" role="switch" aria-checked={item.selected} aria-label={`${item.selected ? '关闭' : '启用'} ${item.name}`}
        disabled={saving || blocked} title={blocked ? refusalMessage(refusal) : undefined} onClick={onToggle}><i/></button>
    </div>
    {item.sourceError && <div className="ln-cap-detail">{<UiText zh={"来源不可用，仍可关闭已有选择。"} />}</div>}
    {hint && <div className="ln-cap-detail">{hint}</div>}
    {item.hookDefinition && <details className="ln-cap-detail"><summary>{<UiText zh={"查看 Hook 正文和范围"} />}</summary><HookScopeSummary scope={item.hookDefinition.reviewScope}/><pre>{item.hookDefinition.body}</pre></details>}
  </article>
}

export function CapabilityPanel({ client, agent, threadId, theme = 'day', compact = false, runDelivery = null, onDirtyChange, onSaved, onLibrary }: {
  client: ThreadClient; agent: AgentProfile; threadId?: string; theme?: 'day' | 'night'; compact?: boolean
  /** 本次运行的交付证据。只由这一个 Run 的回执生成，界面不自己猜「最近一次」。 */
  runDelivery?: RunDeliveryEvidence | null
  onDirtyChange?(dirty: boolean): void; onSaved?(): void; onLibrary?(): void
}) {
  const port = useMemo(() => createCapabilityPort(client,threadId), [client,threadId])
  const [catalog, setCatalog] = useState<CapabilityCatalog | null>(null)
  const [items, setItems] = useState<CapabilityItem[]>([])
  const [kind, setKind] = useState<CapabilityKind>('skill')
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const [review, setReview] = useState<HookReviewSnapshot | null>(null)
  const [preview, setPreview] = useState<'idle' | 'reading' | 'ready' | 'unsupported' | 'error'>('idle')
  const generation = useRef(0)
  const callbacks = useRef({ onDirtyChange, onSaved })
  callbacks.current = { onDirtyChange, onSaved }
  const dirty = !!catalog && !sameSelection(catalog.items, items)
  useEffect(() => { callbacks.current.onDirtyChange?.(dirty) }, [dirty])
  const load = useCallback(async () => {
    const ticket = ++generation.current
    setLoading(true); setSaving(false); setError(''); setReview(null); setSaved(false); setPreview('idle')
    try {
      const next = await port.read(agent.agentId)
      if (ticket !== generation.current) return
      setCatalog(next); setItems(next.items)
    } catch (cause) {
      if (ticket === generation.current) { setError(cause instanceof Error ? cause.message : '能力暂时读取失败。'); setCatalog(null) }
    } finally { if (ticket === generation.current) setLoading(false) }
  }, [agent.agentId, port])
  useEffect(() => { void load(); return () => { generation.current++ } }, [load])
  const toggle = (item: CapabilityItem) => {
    if (saving) return
    setSaved(false); setError(''); setPreview('idle')
    const refusal = selectRefusal(item)
    if (refusal) { setError(refusalMessage(refusal)); return }
    if (toggleWouldConflict(items, item.kind, item.id)) { setError('这个能力与已选择的工具名称冲突，请先关闭冲突项。'); return }
    setItems(current => current.map(row => itemKey(row) === itemKey(item) ? { ...row, selected: !row.selected } : row))
  }
  const submit = async (snapshot?: HookReviewSnapshot) => {
    if (!catalog || saving) return
    if (snapshot && (snapshot.token !== generation.current || snapshot.agentId !== agent.agentId || snapshot.revision !== catalog.revision)) {
      setReview(null); setError('助手或运行范围已改变，请重新读取后审阅。'); return
    }
    const ticket = generation.current
    setSaving(true); setError('')
    try {
      const next = await port.save(catalog, items, snapshot)
      if (ticket !== generation.current) return
      setCatalog(next); setItems(next.items); setReview(null); setSaved(true); setPreview('idle')
      callbacks.current.onSaved?.()
    } catch (cause) {
      if (ticket === generation.current) setError(cause instanceof Error ? cause.message : '保存未完成，修改仍保留。')
    } finally { if (ticket === generation.current) setSaving(false) }
  }
  const requestSave = () => {
    if (!catalog || saving) return
    if (conflictTools(items).length) { setError('请先解决已选能力之间的工具冲突。'); return }
    const risky = highRiskToConfirm(items, catalog.items)
    const hooks = pendingHookReview(items)
    if (!risky.length && !hooks.length) { void submit(); return }
    const snapshot = hookReviewSnapshot({ agentId: agent.agentId, revision: catalog.revision, token: generation.current,
      acknowledgeHighRisk: risky.length > 0, selections: selectionsOf(items), pending: hooks })
    if (!snapshot) { setError('无法读取 Hook 的确切正文，不能批准。'); return }
    setReview(snapshot)
  }
  const inspectNextRun = async () => {
    if (!catalog || dirty) return
    const ticket = generation.current
    setPreview('reading')
    const result = await port.preview(agent.agentId, catalog.runtime)
    if (ticket !== generation.current) return
    setPreview(result.status)
  }
  // Internal collaboration tooling is not a user-selectable work skill. Keep
  // its exact persisted selections in `items` for save/permission comparisons,
  // but do not expose or count the old platform toolbox in the product surface.
  const userItems = items.filter(item => !(item.kind === 'skill' && item.source === '工具箱'))
  const counts = selectionCounts(userItems)
  const category = categories.find(entry => entry.kind === kind)!
  const rows = userItems.filter(item => item.kind === kind && matchesQuery(item, query))
  const total = counts.skill + counts.mcp + counts.rule + counts.hook
  return <section className={`ln-capability-panel ${compact ? 'is-compact' : ''}`} aria-label={`${agent.displayName}的能力`}>
    <nav className="ln-segment-tabs" aria-label={uiAttribute("能力分类")}>{categories.map(entry => <button type="button" key={entry.kind}
      className={kind === entry.kind ? 'is-selected' : ''} aria-pressed={kind === entry.kind} onClick={() => setKind(entry.kind)}>
      {entry.kind==='rule'?uiAttribute('规则'):entry.label}<span className="ln-cap-count">{catalog ? counts[entry.kind] : '—'}</span>
    </button>)}</nav>
    <div className="ln-panel-title"><small>{uiAttribute(category.help)}</small>{onLibrary && <button type="button" className="ln-icon-button" aria-label={uiAttribute("添加能力")} onClick={onLibrary}><Icon name="plus" size={17}/></button>}</div>
    <label className="ln-cap-search"><Icon name="search" size={14}/><input placeholder={uiAttribute("搜索名称或来源…")} aria-label={uiAttribute("搜索能力")} value={query} onChange={event => setQuery(event.target.value)}/></label>
    {loading ? <p className="ln-inspector-empty" role="status">{<UiText zh={"正在读取能力…"} />}</p> : !catalog ? <><FormMessage error>{error || '能力读取失败。'}</FormMessage><button type="button" className="ln-action" onClick={() => { void load() }}>{<UiText zh={"重新读取"} />}</button></> : <>
      {error && <FormMessage error>{error}</FormMessage>}
      <div className="ln-cap-list">{rows.map(item => {
        // 同一道门禁：新启用时才拦，已勾上的仍可取消。
        const refusal = selectRefusal(item)
        return <CapabilityRow key={itemKey(item)} item={item} icon={category.icon} saving={saving}
          refusal={refusal} onToggle={() => toggle(item)}/>
      })}</div>
      {!rows.length && <Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name={category.icon} size={18}/></EmptyMedia><EmptyTitle>{query ? '没有匹配的能力' : kind === 'skill' ? '尚未添加 Skills' : kind === 'mcp' ? '尚未配置工具连接' : kind === 'rule' ? '尚未添加规则' : '尚未添加 Hooks'}</EmptyTitle><EmptyDescription>{query ? '换一个关键词，或清除搜索查看全部能力。' : category.help}</EmptyDescription></EmptyHeader><EmptyContent>{query ? <button type="button" className="ln-action" onClick={() => setQuery('')}>{<UiText zh={"清除搜索"} />}</button> : onLibrary ? <button type="button" className="ln-action" onClick={onLibrary}>{<UiText zh={"打开能力库"} />}</button> : null}</EmptyContent></Empty>}
      <div className={`ln-cap-state ${saved && !dirty ? 'is-saved' : ''}`}><Icon name={dirty ? 'clock' : 'check'} size={13}/><span>{dirty ? '修改尚未保存' : saved ? '已保存，下次运行采用新选择' : `已选 ${total} 项`}</span></div>
      <RunDeliveryLine kind={kind} evidence={runDelivery}/>
      {preview === 'ready' && <FormMessage>{<UiText zh={"已生成下次运行的配置。"} />}</FormMessage>}
      {preview === 'unsupported' && <FormMessage>{<UiText zh={"当前 AI 引擎不支持配置预览，已保存的选择会保留。"} />}</FormMessage>}
      {preview === 'error' && <FormMessage error>{<UiText zh={"运行配置预览失败，已保存的选择不受影响。"} />}</FormMessage>}
      <footer className="ln-form-actions"><button type="button" className="ln-action" disabled={saving || dirty || preview === 'reading'} onClick={() => { void inspectNextRun() }}>{preview === 'reading' ? '检查中…' : '检查下次配置'}</button>
        <button type="button" className="ln-action is-primary" disabled={!dirty || saving} onClick={requestSave}>{saving ? '保存中…' : '保存选择'}</button></footer>
    </>}
    <SurfaceDialog open={review !== null} title={uiAttribute("确认这次能力授权")} description={uiAttribute("只适用于列出的内容和运行范围，不授予整机或其他助手的权限。")} theme={theme} onClose={() => { if (!saving) setReview(null) }} className="ln-room-dialog">
      <div className="ln-room-content">{review && <>
        {highRiskToConfirm(items, catalog?.items ?? []).map(item => <div className="ln-review-card" key={itemKey(item)}><h3>{item.name}</h3><p>{item.note || '此能力可能执行命令或修改外部资源。'}</p></div>)}
        {review.entries.map(entry => <div className="ln-review-card" key={entry.id}><h3>{entry.name}</h3><HookScopeSummary scope={entry.scope}/><pre>{entry.body}</pre></div>)}
        {error && <FormMessage error>{error}</FormMessage>}
        <footer className="ln-form-actions"><button type="button" className="ln-action" disabled={saving} onClick={() => setReview(null)}>{<UiText zh={"取消"} />}</button><button type="button" className="ln-action is-primary" disabled={saving} onClick={() => { void submit(review) }}>{saving ? '保存中…' : '确认范围并保存'}</button></footer>
      </>}</div>
    </SurfaceDialog>
  </section>
}
