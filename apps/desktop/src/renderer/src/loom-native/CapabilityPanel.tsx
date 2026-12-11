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
  { kind: 'skill', label: '技能', icon: 'bulb', help: '选择这个助手可以按需使用的工作方法。' },
  { kind: 'mcp', label: '工具（MCP）', icon: 'globe', help: '让助手连上外部工具，比如 GitHub、浏览器、数据库' },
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
 * 助手最近一次运行里，哪些技能和工具真的加载了。只读取这一次运行的记录，
 * 不用旧运行或下次运行的预览顶替。
 */
export type RunDeliveryEvidence = {
  /** 这次运行属于哪位助手；界面只认这个 agent，不拿别人的运行顶替。 */
  agentId?: string
  /** 这次运行自己的编号。 */
  agentRunId: string
  status: AgentRunDiagnosticView['status']
  manifest: AgentRunDiagnosticView['contextManifest']
  /** 运行端是否收下这次输入。null 表示记录里没写。 */
  delivery: RuntimeInputDeliveryView['status'] | null
  /** 同一份记录里的逐项明细。缺了就只说没有记录。 */
  skills?: readonly SkillExposureEntry[] | null
  mcp?: readonly McpExposureEntry[] | null
}

/** 三类运行范围对 Hook 的真实支持。远程 Pi 不执行本地 Hook，Claude Code 和 Codex 不支持。 */
export type HookRunSupport = 'local' | 'remote' | 'unsupported'

export function hookRunSupport(runtime: string | null, location?: 'local' | 'remote'): HookRunSupport {
  if (runtime === 'pi') return location === 'remote' ? 'remote' : 'local'
  if (runtime === 'claude-code-cli' || runtime === 'codex-cli') return 'unsupported'
  return 'local'
}

export type RunLoadIssue = { name: string; reason: string }
export type RunLoadSummary = { skills: number; tools: number; issues: RunLoadIssue[] }

function skillLoadReason(status: SkillExposureEntry['status']): string {
  if (status === 'stale') return uiAttribute('版本已过期')
  if (status === 'shadowed') return uiAttribute('被同名技能覆盖')
  if (status === 'error') return uiAttribute('读取失败')
  return ''
}

function toolLoadReason(status: McpExposureEntry['status']): string {
  if (status === 'skipped_native_name_conflict') return uiAttribute('与本机同名工具冲突')
  if (status === 'disabled') return uiAttribute('已停用')
  if (status === 'unassigned') return uiAttribute('没有分配给这个助手')
  if (status === 'adapter_unsupported') return uiAttribute('这个 AI 引擎不支持')
  if (status === 'missing_environment') return uiAttribute('缺少运行所需的环境')
  if (status === 'invalid') return uiAttribute('配置无效')
  return ''
}

/** 一次运行的加载结果：成功加载的数量，加上没加载成功的条目和原因。 */
export function runLoadSummary(evidence: RunDeliveryEvidence): RunLoadSummary {
  const skills = evidence.skills ?? []
  const tools = evidence.mcp ?? []
  return {
    skills: skills.filter(entry => entry.status === 'ready').length,
    tools: tools.filter(entry => entry.status === 'ready').length,
    issues: [
      ...skills.filter(entry => entry.status !== 'ready').map(entry => ({ name: entry.name, reason: skillLoadReason(entry.status) })),
      ...tools.filter(entry => entry.status !== 'ready').map(entry => ({ name: entry.name, reason: toolLoadReason(entry.status) }))
    ]
  }
}

/** 折叠的「运行详情」：没有运行记录就什么都不画，有记录才写一句加载结果和没加载成功的条目。 */
export function RunDetails({ runId, evidence, failed = false, onRefresh }: {
  runId: string | null; evidence: RunDeliveryEvidence | null; failed?: boolean; onRefresh?(): void
}) {
  if (!runId) return null
  const summary = evidence ? runLoadSummary(evidence) : null
  return <details className="ln-cap-run-details">
    <summary>{<UiText zh={"运行详情"} />}</summary>
    {failed ? <p className="ln-native-help">{<UiText zh={"这次运行的信息暂时读不到，稍后再试。"} />}</p>
      : summary ? <>
        <p className="ln-native-help">{uiAttribute('上次运行加载了 {0} 个技能、{1} 个工具', summary.skills, summary.tools)}</p>
        {summary.issues.length > 0 && <ul className="ln-cap-run-issues">{summary.issues.map((issue, index) => <li key={`${issue.name}-${index}`}><strong>{issue.name}</strong>{issue.reason}</li>)}</ul>}
      </> : <p className="ln-native-help">{<UiText zh={"这次运行的加载情况没有记录。"} />}</p>}
    {onRefresh && <button type="button" className="ln-action" onClick={onRefresh}>{<UiText zh={"刷新"} />}</button>}
  </details>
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
  /** 这个助手最近一次运行的加载记录；收起显示，没有运行就不显示。 */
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
  const support = hookRunSupport(agent.runtimeConfiguration?.adapterKind ?? null, agent.executionAvailability?.location)
  const hookLine = kind === 'hook' && support !== 'local'
  return <section className={`ln-capability-panel ${compact ? 'is-compact' : ''}`} aria-label={`${agent.displayName}的能力`}>
    <nav className="ln-segment-tabs" aria-label={uiAttribute("能力分类")}>{categories.map(entry => <button type="button" key={entry.kind}
      className={kind === entry.kind ? 'is-selected' : ''} aria-pressed={kind === entry.kind} onClick={() => setKind(entry.kind)}>
      {uiAttribute(entry.label)}<span className="ln-cap-count">{catalog ? counts[entry.kind] : '—'}</span>
    </button>)}</nav>
    <div className="ln-panel-title"><small>{uiAttribute(category.help)}</small>{onLibrary && <button type="button" className="ln-icon-button" aria-label={uiAttribute("添加能力")} onClick={onLibrary}><Icon name="plus" size={17}/></button>}</div>
    {hookLine ? <p className="ln-native-help">{support === 'remote' ? <UiText zh={"远程主机暂不支持"} /> : <UiText zh={"暂不支持"} />}</p> : <>
    <label className="ln-cap-search"><Icon name="search" size={14}/><input placeholder={uiAttribute("搜索名称或来源…")} aria-label={uiAttribute("搜索能力")} value={query} onChange={event => setQuery(event.target.value)}/></label>
    {loading ? <p className="ln-inspector-empty" role="status">{<UiText zh={"正在读取能力…"} />}</p> : !catalog ? <><FormMessage error>{error || '能力读取失败。'}</FormMessage><button type="button" className="ln-action" onClick={() => { void load() }}>{<UiText zh={"重新读取"} />}</button></> : <>
      {error && <FormMessage error>{error}</FormMessage>}
      <div className="ln-cap-list">{rows.map(item => {
        // 同一道门禁：新启用时才拦，已勾上的仍可取消。
        const refusal = selectRefusal(item)
        return <CapabilityRow key={itemKey(item)} item={item} icon={category.icon} saving={saving}
          refusal={refusal} onToggle={() => toggle(item)}/>
      })}</div>
      {!rows.length && <Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name={category.icon} size={18}/></EmptyMedia><EmptyTitle>{query ? uiAttribute('没有匹配的能力') : kind === 'skill' ? <UiText zh={"还没有技能"} /> : kind === 'mcp' ? <UiText zh={"还没有工具"} /> : kind === 'rule' ? '尚未添加规则' : '尚未添加 Hooks'}</EmptyTitle><EmptyDescription>{query ? '换一个关键词，或清除搜索查看全部能力。' : category.help}</EmptyDescription></EmptyHeader><EmptyContent>{query ? <button type="button" className="ln-action" onClick={() => setQuery('')}>{<UiText zh={"清除搜索"} />}</button> : onLibrary ? <button type="button" className="ln-action" onClick={onLibrary}>{<UiText zh={"打开能力库"} />}</button> : null}</EmptyContent></Empty>}
      <div className={`ln-cap-state ${saved && !dirty ? 'is-saved' : ''}`}><Icon name={dirty ? 'clock' : 'check'} size={13}/><span>{dirty ? '修改尚未保存' : saved ? '已保存，下次运行生效' : `已选 ${total} 项`}</span></div>
      <RunDetails runId={runDelivery?.agentRunId ?? null} evidence={runDelivery}/>
      {preview === 'ready' && <FormMessage>{<UiText zh={"已生成下次运行的配置。"} />}</FormMessage>}
      {preview === 'unsupported' && <FormMessage>{<UiText zh={"当前 AI 引擎不支持配置预览，已保存的选择会保留。"} />}</FormMessage>}
      {preview === 'error' && <FormMessage error>{<UiText zh={"运行配置预览失败，已保存的选择不受影响。"} />}</FormMessage>}
      <footer className="ln-form-actions"><button type="button" className="ln-action" disabled={saving || dirty || preview === 'reading'} onClick={() => { void inspectNextRun() }}>{preview === 'reading' ? '检查中…' : '检查下次配置'}</button>
        <button type="button" className="ln-action is-primary" disabled={!dirty || saving} onClick={requestSave}>{saving ? '保存中…' : '保存选择'}</button></footer>
    </>}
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
