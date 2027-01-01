import { LearnedSkillsPanel } from './LearnedSkillsPanel'
import { explicitModelSelection, modelMenuValue, thinkingLevelChoiceLabel, thinkingLevelValues, type RuntimeSaved } from './ComposerModelPicker'
import { isExplicitModel, modelChoices, modelDisplayName, modelShortName, modelSourceLabel } from './composer-model-label'
import { BotMemoryTab } from './BotMemoryTab'
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import './assistant-studio.css'
import { presentErrorMessage } from '../error-message'
import { displayAgentName, displayAgentRole } from '../seed-copy'
import { ASSISTANT_ROLE_STARTERS } from './assistant-starters'
import type { MemberRuntimeConfiguration, PermissionOptionDescriptor, PiPurgeSelection } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import type { AgentProfile } from './types'
import { Avatar } from './Avatar'
import { Icon } from './icons'
import { ChoiceMenu, FormMessage, SurfaceDialog, UnsavedNotice } from './Controls'
import { ContextActionMenu } from './ContextActionMenu'
import { useSortableList } from './useSortableList'
import { AssistantCapabilityEditor } from './AssistantCapabilityEditor'
import { AssistantAvatarPicker } from './AssistantAvatarPicker'
import { QuickNewBotForm } from './QuickNewBotForm'
import { lineDiff } from './persona-import-diff'
import { importPersonaMarkdownFile } from './persona-markdown'
import { ExecutionPanel } from './ExecutionPanel'
import {
  ASSISTANT_RUNTIME_REGISTRY, assistantIdentityOf, assistantRuntimeAvailabilityLabel, assistantRuntimeChoice, assistantRuntimeZones, editedAssistantIdentityPatch,
  createAssistant, piPurgeNeedsFileGrant, readAssistant, readAssistantRuntimeOptions, reorderAssistants, saveAssistantAvatar, saveAssistantIdentity,
  saveAssistantRuntime, withPiPurgeFileGrant,
  type AssistantIdentity, type AssistantRuntimeKind, type AssistantRuntimeOption
} from './assistant-service'
import { UiText, uiAttribute, useInterfaceLanguage } from '../interface-language'

const blankIdentity = (): AssistantIdentity => ({ name: '', role: '', purpose: '', style: [], instructions: '' })
export function AssistantLearnedTab({ environment, agent }: { environment: BusinessEnvironment; agent: AgentProfile | null }) {
  return agent ? <LearnedSkillsPanel environment={environment} agentId={agent.agentId}/> : null
}
// 独立记忆只服务当前选中的助手；没选中时和「学到」一样什么都不画，不去猜一个默认助手。
export function AssistantMemoryTab({ environment, agent }: { environment: BusinessEnvironment; agent: AgentProfile | null }) {
  return agent ? <BotMemoryTab environment={environment} agent={agent}/> : null
}
/** 新建完成后的直达入口：三个去处都是已有页面（记忆 Tab / 能力 Tab / RoomDialog），不另开流程。 */
export function AssistantCreatedGuide({ onOpen, onCreateRoom }: {
  onOpen(tab: 'memory' | 'capabilities'): void
  onCreateRoom?(): void
}) {
  const open = onCreateRoom
  return <section className="ln-settings-card" role="group" aria-label={uiAttribute('下一步')} data-testid="assistant-created-guide">
    <div className="ln-settings-card-head"><div><h3>{<UiText zh={"下一步"} />}</h3><p>{<UiText zh={"引擎、能力和工作目录都可以稍后设置，选择模板不会自动授权"} />}</p></div></div>
    <div className="ln-native-filter">
      <button type="button" className="ln-action" data-testid="assistant-guide-memory" onClick={() => onOpen('memory')}>{<UiText zh={"记忆"} />}</button>
      <button type="button" className="ln-action" data-testid="assistant-guide-capabilities" onClick={() => onOpen('capabilities')}>{<UiText zh={"能力"} />}</button>
      {open && <button type="button" className="ln-action is-primary" data-testid="assistant-guide-room" onClick={() => open()}>{<UiText zh={"新建群聊"} />}</button>}
    </div>
  </section>
}
// 职责模板来自职业起点（`AssistantRoleStarter`）：`name` 是起点自己的显示标签，不再是人名。
// 选中只填职责/用途/沟通方式与工作约定，名称输入保持用户已经写下的内容。
// 当前八个起点的 name 与 role 同义，所以 role 只在它确实多说了什么时进说明，不重复一遍标签。
const purposeTemplates = ASSISTANT_ROLE_STARTERS.map(starter => ({
  value: starter.id, label: starter.name,
  description: starter.role === starter.name ? undefined : starter.role,
  role: starter.role, purpose: starter.purpose, style: [...starter.style]
}))

type ImportedPersona = Awaited<ReturnType<typeof importPersonaMarkdownFile>>

function PersonaImportField({ draft, dirty, disabled, theme, onStart, onError, onApply }: {
  draft: string; dirty: boolean; disabled: boolean; theme: 'day' | 'night'
  onStart(): void; onError(message: string): void; onApply(imported: ImportedPersona): void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<ImportedPersona | null>(null)
  // Read the live draft, not the one captured before the asynchronous file read/hash.
  const receive = useEffectEvent((imported: ImportedPersona) => {
    if (draft || dirty) setPreview(imported)
    else onApply(imported)
  })
  useLayoutEffect(() => {
    if (!file) return
    let active = true
    void importPersonaMarkdownFile(file).then(imported => {
      if (!active) return
      setFile(null)
      receive(imported)
    }, cause => {
      if (!active) return
      setFile(null)
      onError(cause instanceof Error ? cause.message : uiAttribute('没能导入 Markdown 文件'))
    })
    // Retire this read at commit when another file replaces it or this editor unmounts.
    return () => { active = false }
  }, [file, onError])

  const diff = preview && lineDiff(draft, preview.persona)
  return <>
    <label className="ln-field"><span>{uiAttribute('从 Markdown 文件导入')}</span>
      <input ref={input} aria-label={uiAttribute('从 Markdown 文件导入')} type="file" accept=".md,text/markdown" disabled={disabled} onChange={event => {
        const next = event.currentTarget.files?.[0]
        event.currentTarget.value = ''
        if (next) { onStart(); setPreview(null); setFile(next) }
      }}/>
      <small>{uiAttribute('正文用作补充设定，文件名、版本和许可信息会一并保留')}</small>
    </label>
    {preview && diff && <SurfaceDialog open title={uiAttribute('预览人格导入')} theme={theme} className="ln-room-dialog"
      description={uiAttribute('应用后会替换草稿中的设定和来源。点「保存人格」才会保存。')}
      closeLabel={uiAttribute('关闭')} onClose={() => setPreview(null)}
      onCloseAutoFocus={event => { if (input.current) { event.preventDefault(); input.current.focus() } }}>
      <div className="ln-room-content">
        <div className="ln-review-card"><h3>{preview.source.fileName}</h3><p>SHA-256 {preview.source.sha256}</p>
          <pre>{diff.text}</pre>
          {diff.truncated && <p>{uiAttribute('这里只预览一部分，应用时会导入全文')}</p>}
        </div>
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" onClick={() => setPreview(null)}>{uiAttribute('取消')}</button>
          <button type="button" className="ln-action is-primary" disabled={disabled} onClick={() => { onApply(preview); setPreview(null) }}>{uiAttribute('应用到草稿')}</button>
        </footer>
      </div>
    </SurfaceDialog>}
  </>
}

/** The Studio's one Runtime save path; tests enter here instead of calling the service directly. */
export type AssistantRuntimeSaveResult =
  | { status: 'saved'; version: number }
  | { status: 'failed'; message: string }
export async function saveAssistantRuntimeFromStudio({ client, agent, choice }: {
  client: BusinessEnvironment['client']; agent: AgentProfile; choice: MemberRuntimeConfiguration
}): Promise<AssistantRuntimeSaveResult> {
  try {
    const result = await saveAssistantRuntime({ client, agent, choice })
    return { status: 'saved', version: result.version }
  } catch (cause) {
    return { status: 'failed', message: cause instanceof Error ? cause.message : uiAttribute('还不能确认设置是否已保存，请刷新后查看') }
  }
}

export function AssistantStudio({ open, environment, agents, initialAgentId, initialCreate = false, threadId, theme = 'day', onClose, onRefresh, onRuntimeSaved, onLibrary, catalogEpoch = 0, onCreatedConversation, onCreateRoom }: {
  open: boolean; environment: BusinessEnvironment; agents: AgentProfile[]; initialAgentId?: string; initialCreate?: boolean; threadId?: string
  theme?: 'day' | 'night'; onClose(): void; onRefresh(): Promise<void>; onRuntimeSaved?: RuntimeSaved; onLibrary?(): void; catalogEpoch?: number; onCreatedConversation?(threadId: string): Promise<void> | void
  /** 创建后的「建群」引导沿用现有 RoomDialog（由调用方打开）；没有这个入口就不画那个按钮。 */
  onCreateRoom?(): void
}) {
  const [selected, setSelected] = useState<string | null>(null)
  const [local, setLocal] = useState<AgentProfile | null>(null)
  // 资料 also holds Pi Purge (人格) for the built-in primary assistant, and 引擎 also
  // holds the 工作位置 panel; five tabs cover identity, capability, memory, engine, learned.
  const [tab, setTab] = useState<'identity' | 'capabilities' | 'memory' | 'runtime' | 'learned'>('identity')
  const [identity, setIdentity] = useState<AssistantIdentity>(blankIdentity)
  const [identityTouched, setIdentityTouched] = useState<Partial<Record<keyof AssistantIdentity, boolean>>>({})
  const [baseline, setBaseline] = useState('')
  const [options, setOptions] = useState<AssistantRuntimeOption[]>([])
  const [runtime, setRuntime] = useState<MemberRuntimeConfiguration | null>(null)
  const [runtimeBase, setRuntimeBase] = useState('null')
  const [capDirty, setCapDirty] = useState(false)
  const [locationDirty, setLocationDirty] = useState(false)
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null)
  const [dangerConfirm, setDangerConfirm] = useState(false)
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null)
  const [orderError, setOrderError] = useState('')
  const [menu, setMenu] = useState<{ id: string; point: { x: number; y: number } } | null>(null)
  const [saving, setSaving] = useState(false)
  const busy = saving || pendingOrder !== null
  const [childBusy, setChildBusy] = useState(false)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [loadingRuntime, setLoadingRuntime] = useState(false)
  // 刚建好的助手才显示「下一步」直达入口；换人、重开 Studio 都会清掉。
  const [createdGuide, setCreatedGuide] = useState<string | null>(null)
  const generation = useRef(0)
  const interfaceLanguage = useInterfaceLanguage()
  const listSeparator = useMemo(() => uiAttribute('、'), [interfaceLanguage])
  const createCommandId = useRef<string | null>(null)
  // 名单直接使用 Core 交来的 live agents；重名检查、
  // member_order 顺序和历史仍用全量 `agents`（见 saveAssistantIdentity 与 QuickNewBotForm）。
  const liveAgents = useMemo(() => agents.filter(agent => agent.presence !== 'removed' && !agent.removedAt), [agents])
  const roster = useMemo(() => {
    if (!pendingOrder) return liveAgents
    const rank = new Map<string, number>(pendingOrder.map((id, index) => [id, index]))
    return [...liveAgents].sort((a, b) => (rank.get(a.agentId) ?? Infinity) - (rank.get(b.agentId) ?? Infinity))
  }, [liveAgents, pendingOrder])
  const menuAgent = liveAgents.find(agent => agent.agentId === menu?.id)
  const choose = (agent: AgentProfile | null) => {
    setMenu(null); setOrderError('')
    generation.current++; createCommandId.current = null; setSelected(agent?.agentId ?? null); setLocal(agent)
    const next = agent ? assistantIdentityOf(agent) : blankIdentity()
    setIdentity(next); setIdentityTouched({}); setBaseline(JSON.stringify(next)); setRuntime(agent?.runtimeConfiguration ?? null)
    setRuntimeBase(JSON.stringify(agent?.runtimeConfiguration ?? null)); setTab('identity')
    setCapDirty(false); setLocationDirty(false); setError(''); setMessage(''); setDangerConfirm(false); setCreatedGuide(null)
  }
  useEffect(() => {
    // 显式指定（initialAgentId）优先；否则默认选中第一个可见成员。
    if (open) choose(initialCreate ? null : agents.find(agent => agent.agentId === initialAgentId) ?? liveAgents[0] ?? null)
  }, [open, initialAgentId, initialCreate])
  useEffect(() => {
    if (!open) return
    let active = true
    setLoadingRuntime(true)
    void readAssistantRuntimeOptions(environment.client).then(value => { if (active) setOptions(value) })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : uiAttribute('没能加载 AI 引擎列表')) })
      .finally(() => { if (active) setLoadingRuntime(false) })
    return () => { active = false }
  }, [environment.client, open])
  const identityDirty = JSON.stringify(identity) !== baseline
  const runtimeDirty = JSON.stringify(runtime) !== runtimeBase
  const rosterProfile = agents.find(agent => agent.agentId === local?.agentId)
  const latest = local && rosterProfile && rosterProfile.version >= local.version ? rosterProfile : local
  const latestConfig = JSON.stringify(latest?.runtimeConfiguration ?? null)
  const externalRuntime = open && !!local && latestConfig !== runtimeBase
  const runtimeConflict = externalRuntime && runtimeDirty
  useEffect(() => {
    if (!latest || !externalRuntime || runtimeDirty || busy) return
    // Never call choose(): incoming model receipts must not reset tabs, identity text or capability drafts.
    setLocal(latest); setRuntime(latest.runtimeConfiguration); setRuntimeBase(latestConfig)
  }, [latest, latestConfig, externalRuntime, runtimeDirty, busy])
  const dirty = identityDirty || runtimeDirty || capDirty || locationDirty
  const guard = (action: () => void) => { if (busy || childBusy) return; if (dirty) setPendingAction(() => action); else action() }
  const openSection = (agent: AgentProfile, section: typeof tab) => {
    if (selected === agent.agentId && tab === section) return
    guard(() => {
      if (selected !== agent.agentId) choose(agent)
      setTab(section)
    })
  }
  const reorder = async (nextIds: string[]) => {
    if (busy || childBusy || avatarBusy) return
    const ticket = generation.current
    setOrderError(''); setPendingOrder(nextIds)
    try {
      await reorderAssistants(environment.client, nextIds)
      // Core bumps every live version, including unchanged positions. Keep the draft intact.
      const [, fresh] = await Promise.all([onRefresh(), local && readAssistant(environment.client, local.agentId)])
      if (ticket === generation.current && local && fresh && fresh.version === local.version + 1) setLocal(fresh)
    } catch (cause) {
      if (ticket === generation.current) setOrderError(cause instanceof Error ? cause.message : uiAttribute('没能保存助手顺序，请稍后重试'))
    } finally {
      setPendingOrder(null)
    }
  }
  const { bindItem } = useSortableList({
    ids: roster.map(agent => agent.agentId),
    disabled: !open || busy || childBusy || avatarBusy,
    onReorder: nextIds => { void reorder(nextIds) },
    onLongPressMenu: (id, point) => setMenu({ id, point })
  })
  const patch = (value: Partial<AssistantIdentity>) => {
    setIdentity(current => ({ ...current, ...value }))
    setIdentityTouched(current => {
      const next = { ...current }
      for (const key of Object.keys(value) as Array<keyof AssistantIdentity>) next[key] = true
      return next
    })
    setError(''); setMessage('')
  }
  const saveIdentity = async () => {
    if (busy) return
    const ticket = generation.current
    setSaving(true); setError(''); setMessage('')
    try {
      const next = local
        ? await saveAssistantIdentity({ client: environment.client, agent: local, agents, patch: editedAssistantIdentityPatch(identity, identityTouched) })
        : await createAssistant({ client: environment.client, identity, commandId: createCommandId.current ??= crypto.randomUUID() })
      if (ticket !== generation.current) return
      setLocal(next); setSelected(next.agentId); setBaseline(JSON.stringify(assistantIdentityOf(next))); setIdentity(assistantIdentityOf(next)); setIdentityTouched({})
      setMessage(local ? uiAttribute('助手资料已保存') : uiAttribute('助手已创建，可以为它选择 AI 引擎和能力'))
      await onRefresh()
    } catch (cause) { if (ticket === generation.current) setError(cause instanceof Error ? cause.message : uiAttribute('没能保存，填写的内容还在')) }
    finally { if (ticket === generation.current) setSaving(false) }
  }
  const option = options.find(value => value.kind === runtime?.adapterKind) ?? null
  const zones = assistantRuntimeZones(options)
  // The avatar has its own Core command and version, so choosing one never
  // touches the identity draft or the Runtime document the user is editing.
  const saveAvatar = async (avatarRef: string | null) => {
    if (!local || busy || avatarBusy) return
    const ticket = generation.current
    const stored = local
    setAvatarBusy(true); setError(''); setMessage('')
    try {
      const next = await saveAssistantAvatar({ client: environment.client, agent: stored, avatarRef })
      if (ticket !== generation.current) return
      setLocal(next); setSelected(next.agentId)
      setMessage(avatarRef ? uiAttribute('头像已保存') : uiAttribute('已恢复自动头像'))
      await onRefresh()
    } catch (cause) { if (ticket === generation.current) setError(cause instanceof Error ? cause.message : uiAttribute('还不能确认头像是否已保存，请刷新后查看')) }
    finally { if (ticket === generation.current) setAvatarBusy(false) }
  }
  const explicitModel = runtime && isExplicitModel(runtime.model, runtime.adapterKind) ? runtime.model : null
  const selectableModels = modelChoices(option?.models ?? [], runtime?.adapterKind)
  const selectedModel = option?.models.find(model => model.id === explicitModel?.modelId && (runtime?.adapterKind === 'deepseek-harness'
    ? (model.runtimeMetadata?.dshSource ?? 'native') === (explicitModel.dshSource ?? 'native') : !explicitModel?.dshSource || model.runtimeMetadata?.dshSource === explicitModel.dshSource)) ?? null
  const savedRuntime = latest?.runtimeConfiguration
  const savedKind = savedRuntime?.adapterKind
  const savedSelection = savedRuntime?.model
  const savedModels = modelChoices(options.find(value => value.kind === savedKind)?.models ?? [], savedKind)
  const savedModel = isExplicitModel(savedSelection, savedKind)
    ? savedModels.find(model => model.id === savedSelection.modelId && (savedKind === 'deepseek-harness'
      ? (model.runtimeMetadata?.dshSource ?? 'native') === (savedSelection.dshSource ?? 'native') : !savedSelection.dshSource || model.runtimeMetadata?.dshSource === savedSelection.dshSource))
    : undefined
  const savedModelLabel = savedModel
    ? [modelDisplayName(savedModel, savedKind), modelSourceLabel(savedModel, savedModels, savedKind)].filter(Boolean).join(' · ')
    : modelShortName(savedSelection, savedKind)
  const switchRuntime = (kind: string) => {
    if (!local) return
    const value = options.find(row => row.kind === kind)
    if (!value?.installation || !value.usable) return
    setRuntime(assistantRuntimeChoice(local, kind as AssistantRuntimeKind, value.installation)); setError(''); setMessage('')
  }
  // One row per Runtime; the zones only decide where a row sits, never what it can do.
  const runtimeOptionButton = (row: AssistantRuntimeOption) => <button type="button" aria-pressed={runtime?.adapterKind === row.kind} key={row.kind} data-testid={`assistant-runtime-${row.kind}`}
    className={runtime?.adapterKind === row.kind ? 'is-selected' : ''} disabled={busy || loadingRuntime || !row.usable} onClick={() => switchRuntime(row.kind)}>
    <span className={`ln-runtime-mark is-${row.kind}`}>{row.kind === 'pi' ? 'π' : row.kind === 'claude-code-cli' ? 'C' : row.kind === 'codex-cli' ? '◧' : 'D'}</span>
    <span><strong>{row.label}</strong><small>{assistantRuntimeAvailabilityLabel(row)}</small></span>
    {runtime?.adapterKind === row.kind && <Icon name="check" size={15}/>}
  </button>
  const updatePermission = (key: string, value: unknown) => setRuntime(current => current ? {
    ...current, permissions: { ...current.permissions, values: { ...current.permissions.values, [key]: value } }
  } : current)
  const updatePiPurge = (patch: Partial<PiPurgeSelection>) => setRuntime(current =>
    current?.adapterKind === 'pi' ? { ...current, piPurge: { mode: 'off', persona: '', ...current.piPurge, ...patch } } : current)
  const applyPersonaToDraft = (imported: ImportedPersona) => {
    updatePiPurge({ mode: 'append', persona: imported.persona, source: imported.source })
    setMessage(uiAttribute('已导入 {0}，保存后下次运行生效', imported.source.fileName))
  }
  const changedDangerous = useMemo(() => {
    if (!runtime || !option) return []
    const before = local?.runtimeConfiguration?.adapterKind === runtime.adapterKind ? local.runtimeConfiguration.permissions.values : {}
    return option.permissionOptions.filter(item => item.risk !== 'normal' && JSON.stringify(before[item.key]) !== JSON.stringify(runtime.permissions.values[item.key]))
  }, [runtime, option, local])
  const saveRuntime = async () => {
    if (!local || !runtime || busy || runtimeConflict) return
    const ticket = generation.current
    setSaving(true); setError(''); setMessage('')
    try {
      const result = await saveAssistantRuntimeFromStudio({ client: environment.client, agent: local, choice: runtime })
      if (ticket !== generation.current) return
      if (result.status === 'failed') { setError(result.message); return }
      setLocal({ ...local, version: result.version, runtimeConfiguration: runtime }); setRuntimeBase(JSON.stringify(runtime))
      setDangerConfirm(false); setMessage(uiAttribute('已保存，下次运行生效'))
      if (onRuntimeSaved) await onRuntimeSaved(local.agentId, runtime, result.version)
      else await onRefresh()
    } catch (cause) { if (ticket === generation.current) setError(cause instanceof Error ? cause.message : uiAttribute('还不能确认设置是否已保存，请刷新后查看')) }
    finally { if (ticket === generation.current) setSaving(false) }
  }
  // A Pi Purge Append draft can only be applied when Core issues a workspace file
  // grant, and that needs a guarded `loom_file_access` mode. The saved config is
  // echoed below, never the draft, so “保存了没有生效” and “没保存” stay distinguishable.
  const savedPurge = local?.runtimeConfiguration?.adapterKind === 'pi'
    ? local.runtimeConfiguration.piPurge ?? null
    : null
  const draftPurge = runtime?.adapterKind === 'pi' ? runtime.piPurge ?? null : null
  const purgeDirty = JSON.stringify(draftPurge) !== JSON.stringify(savedPurge)
  // 口径照上游 pi-purge.ts:263（`已开启（${mode}），每轮注入 ${body.length} 字符`）。
  const purgeStatus = !savedPurge || savedPurge.mode === 'off'
    ? uiAttribute('已保存：只用 Pi 原有设定')
    : uiAttribute("已保存：每轮补充 {0} 个字符，保留 Pi 原有设定", savedPurge.persona.length)
  // Both 「引擎」and 「资料 › 人格」save through one path, so a permission change
  // (including the one-click Pi file grant) still gets its own confirmation.
  const requestSave = () => { if (changedDangerous.length) setDangerConfirm(true); else void saveRuntime() }
  const saveDisabled = !runtimeDirty || !runtime || busy || runtimeConflict || !option?.usable
  const permissionField = (descriptor: PermissionOptionDescriptor) => {
    const value = runtime?.permissions.values[descriptor.key]
    const disabled = !descriptor.supported || busy
    return <label className="ln-field" key={descriptor.key}><span>{descriptor.label}</span>
      {descriptor.valueType === 'enum' ? <ChoiceMenu testId={`permission-${descriptor.key}`} label={descriptor.label} theme={theme} disabled={disabled} value={JSON.stringify(value)}
        onChange={encoded => updatePermission(descriptor.key, JSON.parse(encoded))} choices={descriptor.choices.map(choice => ({ value: JSON.stringify(choice.value), label: choice.label }))}/>
      : descriptor.valueType === 'boolean' ? <button type="button" className="ln-toggle" role="switch" aria-checked={value === true} aria-label={descriptor.label} disabled={disabled} onClick={() => updatePermission(descriptor.key, value !== true)}><i/></button>
      : descriptor.valueType === 'rule_list' ? <div className="ln-review-card"><pre>{JSON.stringify(value ?? [],null,2)}</pre><small>{<UiText zh={"这里仅显示原有权限规则，不能直接编辑"} />}</small></div>
      : <><textarea aria-label={descriptor.label} value={Array.isArray(value) ? value.join('\n') : ''} disabled={disabled} onChange={event => updatePermission(descriptor.key, event.target.value.split('\n').map(line => line.trim()).filter(Boolean))}/><small>{<UiText zh={"每行填一项，引擎会检查格式"} />}</small></>}
      <small>{descriptor.unsupportedReason || descriptor.description}{descriptor.risk !== 'normal' ? ` ${uiAttribute('· 保存前会再确认权限范围')}` : ''}</small>
    </label>
  }
  // The one-click repair sits next to whichever tab the user is editing, because
  // the append switch (资料 › 人格) and the file policy (引擎) are two tabs apart.
  const purgeGrantWarning = piPurgeNeedsFileGrant(runtime) ? <section className="ln-review-card" aria-label={uiAttribute("人格设定文件权限提示")}>
    <h3>{<UiText zh={"保存补充设定需要读写工作目录"} />}</h3>
    <p>{<UiText zh={"更改权限后，还需要你确认并保存"} />}</p>
    <details><summary>{uiAttribute('诊断详情')}</summary><code>pi_purge_requires_file_grant</code></details>
    <button type="button" className="ln-action" disabled={busy} onClick={() => setRuntime(current => current ? withPiPurgeFileGrant(current) : current)}>{<UiText zh={"改为可读写工作目录"} />}</button>
  </section> : null
  const errorNotice = error && <><FormMessage error>{uiAttribute(presentErrorMessage(error))}</FormMessage>{presentErrorMessage(error) !== error && <details><summary>{uiAttribute('诊断详情')}</summary><pre>{error}</pre></details>}</>
  return <SurfaceDialog open={open} title={uiAttribute("助手管理")} theme={theme} onClose={() => guard(onClose)} className="ln-studio">
    <div className="ln-studio-layout"><aside className="ln-studio-roster" aria-label={uiAttribute("助手名单")}>
      {roster.map(agent => <button key={agent.agentId} type="button" data-testid={`assistant-person-${agent.agentId}`}
        data-sortable-id={agent.agentId} {...bindItem(agent.agentId)} aria-haspopup="menu" aria-expanded={menuAgent === agent}
        className={`ln-studio-person ${selected === agent.agentId ? 'is-selected' : ''}`}
        onDragStart={event => event.preventDefault()} onClick={() => { if (selected !== agent.agentId) guard(() => choose(agent)) }}>
        <Avatar agent={agent} size={32}/><span><strong>{displayAgentName(agent)}</strong><small>{displayAgentRole(agent) || uiAttribute('助手')}</small></span>
      </button>)}
      <button type="button" className={`ln-studio-person ${!selected ? 'is-selected' : ''}`} onClick={() => guard(() => choose(null))}><Icon name="plus" size={25}/><span><strong>{<UiText zh={"新建助手"} />}</strong></span></button>
    </aside><div className="ln-studio-main">
      {orderError && <FormMessage error>{uiAttribute(presentErrorMessage(orderError))}</FormMessage>}
      {!local ? <QuickNewBotForm environment={environment} agents={agents} theme={theme} submitLabel={uiAttribute('创建助手')}
      onCancel={() => guard(onClose)} onDirtyChange={setCapDirty} onBusyChange={setChildBusy}
      onCreated={async (created, threadId) => { choose(created); setCreatedGuide(created.agentId); await onRefresh(); if (threadId && onCreatedConversation) { onClose(); await onCreatedConversation(threadId) } }}/> : <><div className="ln-studio-identity"><Avatar agent={local} name={identity.name || uiAttribute('新助手')} size={48}/><div><h3>{local ? displayAgentName(local) : uiAttribute('新助手')}</h3><p>{local ? displayAgentRole(local) || uiAttribute('还没填写职责') : uiAttribute('先写下你想让助手做的事')}</p><button type="button" className="ln-action" style={{ borderRadius: 999, maxWidth: '100%' }}
        aria-label={uiAttribute('{0} · 模型', displayAgentName(local))} title={savedModelLabel ?? undefined}
        onClick={() => { if (tab !== 'runtime') guard(() => setTab('runtime')) }}>{savedModelLabel ?? uiAttribute('引擎默认')}</button></div></div>
      <nav className="ln-segment-tabs ln-studio-tabs" aria-label={uiAttribute("助手配置分区")}>{(['identity','capabilities','memory','runtime','learned'] as const).map((value,index) => <button type="button" key={value} data-testid={`assistant-tab-${value}`} className={tab === value ? 'is-selected' : ''} disabled={!local && value !== 'identity'} onClick={() => guard(() => setTab(value))}>{[uiAttribute('资料'),uiAttribute('能力'),uiAttribute('记忆'),uiAttribute('引擎'),uiAttribute('学到')][index]}</button>)}</nav>
      <div className="ln-studio-content">
        {runtimeConflict && latest && <div className="ln-review-card" role="status">{uiAttribute('引擎设置已在别处更改。你的草稿仍保留，不能覆盖新设置。')}
          <button type="button" className="ln-action" disabled={busy} onClick={() => {
            setLocal(latest); setRuntime(latest.runtimeConfiguration); setRuntimeBase(latestConfig); setDangerConfirm(false)
          }}>{uiAttribute('放弃引擎草稿，载入新设置')}</button></div>}
        {local && createdGuide === local.agentId && <AssistantCreatedGuide onCreateRoom={onCreateRoom} onOpen={value => guard(() => setTab(value))}/>}
        {tab === 'memory' && <AssistantMemoryTab environment={environment} agent={local}/>}
        {tab === 'learned' && <AssistantLearnedTab environment={environment} agent={local}/>}
        {tab === 'identity' && <>
          <section className="ln-settings-card-stack">
          {local && <details className="ln-cap-detail ln-settings-card" style={{ marginLeft:0 }}><summary>{<UiText zh={"头像"} />} <small>{local.avatarRef ? uiAttribute('自定义头像') : uiAttribute('自动头像')}</small></summary><AssistantAvatarPicker client={environment.client} value={local.avatarRef} disabled={busy || avatarBusy} onChange={avatarRef => { void saveAvatar(avatarRef) }}/></details>}
          <section className="ln-settings-card" aria-label={uiAttribute("基本资料")}>
          <div className="ln-field-grid"><label className="ln-field"><span>{<UiText zh={"名称"} />}</span><input data-dialog-initial-focus aria-label={uiAttribute("助手名称")} value={identity.name} maxLength={40} onChange={event => patch({ name: event.target.value })} placeholder={uiAttribute("例如：小禾")}/></label><label className="ln-field"><span>{<UiText zh={"职责"} />}</span><input aria-label={uiAttribute("助手职责")} value={identity.role} maxLength={120} onChange={event => patch({ role: event.target.value })} placeholder={uiAttribute("例如：前端工程师")}/></label></div>
          <label className="ln-field"><span>{<UiText zh={"希望助手帮你做什么？"} />}</span><textarea aria-label={uiAttribute("助手用途")} rows={4} value={identity.purpose} onChange={event => patch({ purpose: event.target.value })} placeholder={uiAttribute("例如：检查网页在手机上的布局，标出需要调整的地方")}/></label>
          <div className="ln-panel-title"><small>{<UiText zh={"用模板填写职责和偏好"} />}</small><ChoiceMenu label={uiAttribute("使用职责模板")} theme={theme} value="" onChange={value => { const template = purposeTemplates.find(row => row.value === value); if (template) patch({ role: uiAttribute(template.role), purpose: uiAttribute(template.purpose), style: template.style.map(value => uiAttribute(value)), instructions: uiAttribute('依据实际结果汇报，遇到阻塞说清原因。用户决定是否接受成果。') }) }} choices={[{ value:'', label:uiAttribute('选择模板') }, ...purposeTemplates.map(template => ({ value: template.value, label:uiAttribute(template.label), description: template.description ? uiAttribute(template.description) : undefined }))]}/></div>
          <label className="ln-field"><span>{<UiText zh={"沟通方式"} />}</span><input aria-label={uiAttribute("助手沟通方式")} value={identity.style.join(listSeparator)} onChange={event => patch({ style: event.target.value.split(/[、,，]/).map(value => value.trim()).filter(Boolean) })} placeholder={uiAttribute("例如：简洁、直接、讲清依据")}/><small>{<UiText zh={"多个词用逗号分开。规则、工具和自动操作在「能力」里设置。"} />}</small></label>
          <details className="ln-cap-detail" style={{ marginLeft:0 }}><summary>{<UiText zh={"补充工作约定"} />}</summary><label className="ln-field" style={{ marginTop:10 }}><textarea aria-label={uiAttribute("补充工作约定")} value={identity.instructions ?? ''} onChange={event => patch({ instructions: event.target.value })}/><small>{<UiText zh={"只对这位助手生效，不会覆盖项目规则或系统权限"} />}</small></label></details>
          </section>
          {errorNotice}{message && <FormMessage>{message}</FormMessage>}
          <footer className="ln-form-actions"><small>{<UiText zh={"保存资料不会更改头像和引擎设置"} />}</small><button type="button" className="ln-action is-primary" disabled={busy || !identityDirty || !identity.name.trim()} onClick={() => { void saveIdentity() }}>{saving ? uiAttribute('保存中…') : local ? uiAttribute('保存资料') : uiAttribute('创建助手')}</button></footer>
          {runtime?.adapterKind === 'pi' && <section className="ln-settings-card" aria-label={uiAttribute("助手人格")}>
              <div className="ln-settings-card-head"><div><h3>{<UiText zh={"助手人格"} />}</h3><p>{<UiText zh={"只作用于这个 Pi 助手"} />}</p></div></div>
              <p className="ln-native-help">{<UiText zh={"补充内容会加在 Pi 原有设定之前，不会改动原文或扩大权限"} />}</p>
              <section className="ln-settings-card-stack" aria-label={uiAttribute("助手人格设定")}>
                <label className="ln-field"><span>{<UiText zh={"启用方式"} />}</span><ChoiceMenu testId="pi-purge-mode" label={uiAttribute("人格启用方式")} theme={theme} value={runtime.piPurge?.mode ?? 'off'} disabled={busy} onChange={value => updatePiPurge({mode: value as 'off' | 'append'})} choices={[{ value:'off', label:uiAttribute('关闭'), description:uiAttribute('不补充设定') }, { value:'append', label:uiAttribute('在原有设定上补充') }]}/></label>
                <PersonaImportField key={local.agentId} draft={runtime.piPurge?.persona ?? ''} dirty={dirty} disabled={busy} theme={theme}
                  onStart={() => { setError(''); setMessage('') }} onError={setError} onApply={applyPersonaToDraft}/>
                <label className="ln-field"><span>{<UiText zh={"角色与偏好"} />}</span><textarea data-dialog-initial-focus data-testid="pi-purge-persona" aria-label={uiAttribute("助手人格提示词")} rows={6} maxLength={16 * 1024} disabled={busy} value={runtime.piPurge?.persona ?? ''} placeholder={uiAttribute("例如：像编辑一样审稿，先指出最影响阅读的问题，再给出改法")} onChange={event => updatePiPurge({persona:event.target.value})}/><small>{purgeStatus}{purgeDirty ? ` ${uiAttribute('· 有修改尚未保存，保存后下次运行生效')}` : ''}</small></label>
                {runtime.piPurge?.source && <details className="ln-cap-detail" style={{ marginLeft: 0, overflowWrap: 'anywhere' }} aria-label={uiAttribute("人格来源")}><summary><UiText zh={"导入来源"}/></summary><p>{runtime.piPurge.source.name ? `${runtime.piPurge.source.name} · ` : ''}{runtime.piPurge.source.fileName}{runtime.piPurge.source.origin ? ` · ${runtime.piPurge.source.origin}` : ''}{runtime.piPurge.source.version ? ` · v${runtime.piPurge.source.version}` : ''}{runtime.piPurge.source.license ? ` · ${runtime.piPurge.source.license}` : ''}</p><p><small>SHA-256 {runtime.piPurge.source.sha256} {<UiText zh={"· 导入于"} />} {runtime.piPurge.source.importedAt}</small></p></details>}
              </section>
              {purgeGrantWarning}
              <footer className="ln-form-actions"><small>{<UiText zh={"人格设定本身不会授予权限"} />}</small><button type="button" className="ln-action is-primary" disabled={saveDisabled} onClick={requestSave}>{saving ? uiAttribute('保存中…') : uiAttribute('保存人格')}</button></footer>
            </section>}
          </section>
        </>}
        {tab === 'capabilities' && local && <AssistantCapabilityEditor key={`${local.agentId}:${catalogEpoch}`} environment={environment} agent={local} threadId={threadId} theme={theme} onDirtyChange={setCapDirty} onBusyChange={setChildBusy} onSaved={() => { void onRefresh() }}/>}
        {tab === 'runtime' && local && <>
          <section className="ln-settings-card-stack">
          <section className="ln-settings-card" aria-label={uiAttribute("AI 引擎")}>
            <div className="ln-settings-card-head"><div><h3>{<UiText zh={"AI 引擎"} />}</h3></div>{loadingRuntime && <span className="ln-status-pill">{<UiText zh={"读取中"} />}</span>}</div>
            <div className="ln-runtime-zones">
              <div className="ln-runtime-zone is-builtin">
                <div className="ln-runtime-zone-head"><strong>{<UiText zh={"内置"} />}</strong><small>{<UiText zh={"主助手默认使用"} />}</small></div>
                <div className="ln-runtime-select-grid" role="group" aria-label={uiAttribute("内置")}>{zones.builtin.map(runtimeOptionButton)}</div>
              </div>
              <div className="ln-runtime-zone">
                <div className="ln-runtime-zone-head"><strong>{<UiText zh={"外接"} />}</strong></div>
                <div className="ln-runtime-select-grid" role="group" aria-label={uiAttribute("外接")}>{zones.external.map(runtimeOptionButton)}</div>
              </div>
            </div>
          </section>
          {runtime && !Object.hasOwn(ASSISTANT_RUNTIME_REGISTRY,runtime.adapterKind) && <FormMessage>{<UiText zh={"当前引擎不在列表里，原设置已保留"} />}</FormMessage>}
          {runtime && option && <>
            <section className="ln-settings-card" aria-label={uiAttribute("模型与权限")}>
            <label className="ln-field"><span>{<UiText zh={"模型"} />}</span><ChoiceMenu label={uiAttribute("助手模型")} theme={theme} disabled={busy} value={selectedModel ? modelMenuValue(selectedModel) : explicitModel ? '__missing' : '__default'} onChange={id => setRuntime(current => {
              if (!current) return current
              if (id === '__default') return { ...current, model: { mode: 'runtime_default' } }
              const next = selectableModels.find(row => modelMenuValue(row) === id)
              return next ? { ...current, model: explicitModelSelection(next, runtime.adapterKind) } : current
            })} choices={[
              { value:'__default', label:uiAttribute('使用引擎默认模型'), description:uiAttribute('不会更改这台电脑的默认模型') },
              ...selectableModels.map(model => ({ value:modelMenuValue(model), label:[modelDisplayName(model, runtime.adapterKind), modelSourceLabel(model, selectableModels, runtime.adapterKind)].filter(Boolean).join(' · ') }))
            ]}/>{explicitModel && !selectedModel && <small>{uiAttribute('已选模型 {0} 不在当前列表里，不会自动切换', modelShortName(runtime.model, runtime.adapterKind) ?? uiAttribute('引擎默认'))}</small>}</label>
            {explicitModel && selectedModel?.options.map(modelOption => {
              const values = thinkingLevelValues(selectedModel, runtime?.adapterKind, modelOption)
              const saved = explicitModel.options[modelOption.key]
              const narrowedPiThinking = runtime?.adapterKind === 'pi' && modelOption.key === 'thinking_level' && Array.isArray(selectedModel.runtimeMetadata?.piThinkingLevels)
              const retainedValue = narrowedPiThinking && typeof saved === 'string' && saved && !values.some(choice => choice.value === saved) ? saved : null
              const choices = [
                ...(retainedValue ? [{ value: retainedValue, label: uiAttribute(thinkingLevelChoiceLabel(runtime.adapterKind, modelOption, { value: retainedValue, label: retainedValue })) + ' · ' + uiAttribute('已保存'), disabled: true }] : []),
                ...values.map(choice => ({ value: choice.value, label: narrowedPiThinking ? uiAttribute(thinkingLevelChoiceLabel(runtime.adapterKind, modelOption, choice)) : choice.label }))
              ]
              const fallback = values.some(choice => choice.value === modelOption.defaultValue) ? modelOption.defaultValue : null
              const value = String(typeof saved === 'string' ? saved : fallback ?? '')
              return <label className="ln-field" key={modelOption.key}><span>{modelOption.label}</span><ChoiceMenu theme={theme} label={modelOption.label} value={value} disabled={busy} onChange={value => setRuntime(current => current?.model.mode === 'explicit' ? { ...current, model: { ...current.model, options: { ...current.model.options, [modelOption.key]:value } } } : current)} choices={choices}/></label>
            })}
            <div className="ln-panel-title"><h3>{<UiText zh={"权限与确认方式"} />}</h3></div>
            {option.permissionOptions.length ? option.permissionOptions.map(permissionField) : <FormMessage>{<UiText zh={"这个引擎没有可调整的权限选项"} />}</FormMessage>}
            {purgeGrantWarning}
            <FormMessage>{<UiText zh={"助手需要授权时，会在对话里问你"} />}</FormMessage>
            </section>
          </>}
          {errorNotice}{message && <FormMessage>{message}</FormMessage>}
          <footer className="ln-form-actions"><small>{runtime?.adapterKind === 'pi' ? uiAttribute('下次运行生效。要修改人格，请打开「资料」。') : uiAttribute('下次运行生效')}</small><button type="button" className="ln-action is-primary" data-testid="assistant-save-runtime" disabled={saveDisabled} onClick={requestSave}>{saving ? uiAttribute('保存中…') : uiAttribute('保存运行配置')}</button></footer>
          <ExecutionPanel environment={environment} agentId={local.agentId} threadId={threadId} theme={theme} onDirtyChange={setLocationDirty} onSaved={() => { void onRefresh() }}/>
          </section>
        </>}
      </div></>}
    </div></div>
    {menuAgent && <ContextActionMenu open={open} anchor={menu?.point ?? null} title={displayAgentName(menuAgent)}
      theme={theme} onClose={() => setMenu(null)} items={[
        { id: 'identity', label: uiAttribute('编辑资料'), onSelect: () => openSection(menuAgent, 'identity') },
        { id: 'runtime', label: uiAttribute('AI 引擎'), onSelect: () => openSection(menuAgent, 'runtime') },
        { id: 'capabilities', label: uiAttribute('能力配置'), onSelect: () => openSection(menuAgent, 'capabilities') }
      ]}/>}
    {pendingAction && <UnsavedNotice theme={theme} onKeep={() => setPendingAction(null)} onDiscard={() => { const action = pendingAction; setPendingAction(null); setCapDirty(false); setLocationDirty(false); if (local) { const restored = assistantIdentityOf(local); setIdentity(restored); setIdentityTouched({}); setBaseline(JSON.stringify(restored)); setRuntime(local.runtimeConfiguration); setRuntimeBase(JSON.stringify(local.runtimeConfiguration)); } action() }}/>}
    <SurfaceDialog open={dangerConfirm} title={uiAttribute("确认权限更改")} description={uiAttribute("请核对以下权限。保存后，正在等待确认的工具操作仍需你单独批准。")} theme={theme} onClose={() => { if (!busy) setDangerConfirm(false) }} className="ln-room-dialog"><div className="ln-room-content">{changedDangerous.map(descriptor => <div className="ln-review-card" key={descriptor.key}><h3>{descriptor.label}</h3><p>{descriptor.description}</p>{descriptor.valueType === 'enum' && descriptor.choices.some(choice => JSON.stringify(choice.value) === JSON.stringify(runtime?.permissions.values[descriptor.key])) ? <p>{descriptor.choices.find(choice => JSON.stringify(choice.value) === JSON.stringify(runtime?.permissions.values[descriptor.key]))?.label}</p> : <pre>{JSON.stringify(runtime?.permissions.values[descriptor.key],null,2)}</pre>}</div>)}{errorNotice}<footer className="ln-form-actions"><button type="button" className="ln-action" disabled={busy} onClick={() => setDangerConfirm(false)}>{<UiText zh={"取消"} />}</button><button type="button" className="ln-action is-primary" data-testid="assistant-confirm-save" disabled={busy} onClick={() => { void saveRuntime() }}>{<UiText zh={"确认并保存"} />}</button></footer></div></SurfaceDialog>
  </SurfaceDialog>
}
