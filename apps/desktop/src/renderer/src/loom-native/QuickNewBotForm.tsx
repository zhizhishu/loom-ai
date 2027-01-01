import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgentProfile, MemberRuntimeConfiguration, WorkspaceSelection } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { UiText, uiAttribute } from '../interface-language'
import { FormMessage } from './Controls'
import { Icon } from './icons'
import { AssistantAvatarPicker } from './AssistantAvatarPicker'
import {
  AssistantCreateRejected,
  assistantRuntimeAvailabilityLabel,
  assistantRuntimeSetupDefaults,
  assistantRuntimeZones,
  readAssistantRuntimeOptions,
  type AssistantRuntimeKind,
  type AssistantRuntimeOption
} from './assistant-service'
import {
  assistantSetupErrorParts,
  finishAssistantSetup,
  newSetupAttempt,
  quickCreateDraft,
  setupProblemList,
  setupSignature,
  type AssistantSetupAttempt,
  type AssistantSetupDraft
} from './assistant-onboarding'
import { chooseRoomWorkspace, emptyRoomDraft, roomPort } from './room-service'
import './quick-create.css'

/** 与创建向导弹出的运行端标记同一套字符，只用于卡片上的小图标。 */
const RUNTIME_MARKS: Record<string, string> = { 'claude-code-cli': 'C', 'codex-cli': '◧', 'deepseek-harness': 'D', pi: 'π' }

export type QuickNewBotFormProps = {
  environment: BusinessEnvironment
  agents: AgentProfile[]
  theme: 'day' | 'night'
  /** 默认创建后直接打开一段对话；群聊里的内联新建传 false，创建完回到群聊。 */
  openConversation?: boolean
  submitLabel?: string
  onCreated(agent: AgentProfile, threadId: string | null): Promise<void> | void
  onCancel?(): void
  onDirtyChange?(dirty: boolean): void
  onBusyChange?(busy: boolean): void
}

function emptyDraft(): AssistantSetupDraft {
  return { identity: { name: '', role: '', purpose: '', style: [] }, avatarRef: null, runtime: null, capabilityKeys: [], workspace: null, openConversation: true }
}

/** 运行端卡片只陈述真实可用的安装；缺安装与坏安装分开说。 */
function engineCards(options: readonly AssistantRuntimeOption[]): AssistantRuntimeOption[] {
  const zones = assistantRuntimeZones(options)
  return [...zones.builtin, ...zones.external]
}

function engineHint(option: AssistantRuntimeOption): string | null {
  if (option.usable) return option.kind === 'pi' ? null : assistantRuntimeAvailabilityLabel(option)
  if (option.kind === 'pi') return uiAttribute('去「设置 › AI 引擎」检查 Pi 连接')
  return option.installation ? uiAttribute('检查连接设置') : uiAttribute('未安装，可在「设置 › AI 引擎」中安装')
}

/**
 * 一页新建助手：名字、头像、AI 引擎就够用了；人设与工作目录收在「更多选项」里。
 * 提交仍走 finishAssistantSetup：members.create → members.runtime.set → 能力保存 → 可选地 createRoom，
 * 命令 ID 留在组件内复用，未知结果重试不会创建第二位助手。
 */
export function QuickNewBotForm({ environment, agents, openConversation = true, submitLabel, onCreated, onCancel, onDirtyChange, onBusyChange }: QuickNewBotFormProps) {
  const port = useMemo(() => roomPort(environment), [environment])
  const [options, setOptions] = useState<AssistantRuntimeOption[]>([])
  const [loading, setLoading] = useState(true)
  const [optionsError, setOptionsError] = useState(false)
  const [engineKind, setEngineKind] = useState<AssistantRuntimeKind | null>(null)
  const [name, setName] = useState('')
  const [avatarRef, setAvatarRef] = useState<string | null>(null)
  const [persona, setPersona] = useState('')
  const [workspace, setWorkspace] = useState<WorkspaceSelection | null>(null)
  const [picking, setPicking] = useState(false)
  const [avatarOpen, setAvatarOpen] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  const [touched, setTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [error, setError] = useState('')
  const [unknown, setUnknown] = useState(false)
  const attempt = useRef<AssistantSetupAttempt | null>(null)
  const ticket = useRef(0)
  const pending = busy || picking || avatarBusy

  const readOptions = useCallback(async () => {
    const generation = ++ticket.current
    setLoading(true)
    setOptionsError(false)
    try {
      const value = await readAssistantRuntimeOptions(environment.client)
      if (generation !== ticket.current) return
      setOptions(value)
      const firstUsable = engineCards(value).find(option => option.usable)
      setEngineKind(current => value.some(option => option.usable && option.kind === current) ? current : firstUsable?.kind ?? null)
    } catch {
      if (generation !== ticket.current) return
      setOptions([])
      setEngineKind(null)
      setOptionsError(true)
    } finally {
      if (generation === ticket.current) setLoading(false)
    }
  }, [environment.client])
  useEffect(() => { void readOptions(); return () => { ticket.current++ } }, [readOptions])

  useEffect(() => { onBusyChange?.(pending); return () => onBusyChange?.(false) }, [pending, onBusyChange])
  useEffect(() => { onDirtyChange?.(touched); return () => onDirtyChange?.(false) }, [touched, onDirtyChange])

  const engine = options.find(option => option.kind === engineKind && option.usable) ?? null
  const risky = engine ? engine.permissionOptions.filter(option => option.risk === 'dangerous') : []
  const cards = engineCards(options)
  const anyUsable = cards.some(option => option.usable)

  const runtimeFor = (option: AssistantRuntimeOption | null): MemberRuntimeConfiguration | null => {
    if (!option) return null
    // 新建助手只带安装自己的默认模型与默认权限；高级选项不在这里改动。
    const value = assistantRuntimeSetupDefaults(option)
    if (!value) return null
    if (option.installation?.snapshot?.permissionSchemaVersion !== undefined) value.permissions.schemaVersion = option.installation.snapshot.permissionSchemaVersion
    return value
  }
  const draftFor = (): AssistantSetupDraft => {
    const base: AssistantSetupDraft = {
      ...emptyDraft(),
      identity: { name, role: '', purpose: persona, style: [] },
      avatarRef,
      runtime: runtimeFor(engine),
      workspace,
      openConversation
    }
    // 没有任何可用引擎时只创建身份；Core 之后可以在助手管理里补引擎。
    return base.runtime ? base : quickCreateDraft(base)
  }
  const draft = draftFor()
  const problems = setupProblemList(draft, agents.map(agent => agent.displayName))
  const blocked = busy || picking || loading || !name.trim() || problems.length > 0 || (risky.length > 0 && !acknowledged)

  const edited = () => {
    setTouched(true)
    setError('')
    // 未知结果后改了草稿就不再复用原命令：下一次提交是一次新的、明确的创建。
    if (unknown) { setUnknown(false); attempt.current = null }
  }
  const chooseEngine = (option: AssistantRuntimeOption) => {
    if (!option.usable || busy) return
    setEngineKind(option.kind)
    setAcknowledged(false)
    edited()
  }
  const chooseFolder = async () => {
    if (busy || picking) return
    setPicking(true)
    setError('')
    try {
      const value = await chooseRoomWorkspace(port, emptyRoomDraft())
      if (value.workspace) { setWorkspace(value.workspace); edited() }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : uiAttribute('没能选中工作目录，请重试'))
    } finally {
      setPicking(false)
    }
  }
  const submit = async () => {
    if (blocked) return
    const target = draftFor()
    const issues = setupProblemList(target, agents.map(agent => agent.displayName))
    setTouched(true)
    if (issues.length) return
    if (attempt.current && attempt.current.signature !== setupSignature(target)) attempt.current = null
    attempt.current ??= newSetupAttempt(target)
    const current = attempt.current
    setBusy(true)
    setError('')
    setUnknown(false)
    try {
      const result = await finishAssistantSetup(environment, target, current)
      // 一页表单不选能力，正常不会走到能力确认；保留这条真实的兜底路径。
      if (result.status === 'review') { await onCreated(result.agent, null); return }
      await onCreated(result.agent, result.threadId)
    } catch (cause) {
      const parts = assistantSetupErrorParts(cause)
      if (parts) {
        if (!attempt.current?.agentId) attempt.current = null
        setError(parts.map(part => uiAttribute(part.key, ...part.params)).join(' '))
      } else if (cause instanceof AssistantCreateRejected) {
        // 明确的拒绝证明这次没有创建任何身份，可以换一个名字重来。
        attempt.current = null
        setError(cause.message)
      } else {
        // 回执丢失或读回失败：保留输入与同一组命令 ID，重试沿用原请求。
        setUnknown(true)
        setError(uiAttribute('连接超时，请重试'))
      }
    } finally {
      setBusy(false)
    }
  }

  return <form className="ln-qc-form" onSubmit={event => { event.preventDefault(); void submit() }}>
    <label className="ln-field ln-qc-name"><span>{<UiText zh={"名字"} />}</span>
      <input autoFocus data-dialog-initial-focus aria-label={uiAttribute('新助手名称')} value={name} maxLength={40} disabled={busy}
        placeholder={uiAttribute('例如：小禾')}
        onBlur={() => setTouched(true)}
        onChange={event => { setName(event.target.value); edited() }}/>
    </label>
    {touched && problems.length > 0 && <FormMessage error>{problems.map(problem => uiAttribute(problem.message)).join(' ')}</FormMessage>}
    <details className="ln-qc-avatar" onToggle={event => setAvatarOpen(event.currentTarget.open)}>
      <summary>
        <span>{<UiText zh={"头像"} />}</span>
        <small className="ln-qc-summary-meta">{avatarRef ? <UiText zh={"自定义头像"} /> : <UiText zh={"自动头像"} />}</small>
        <Icon name="down" size={14} className="ln-qc-chevron"/>
      </summary>
      {avatarOpen && <AssistantAvatarPicker client={environment.client} value={avatarRef} disabled={busy}
        onBusyChange={setAvatarBusy} onChange={value => { setAvatarRef(value); edited() }}/>}
    </details>
    <section className="ln-qc-section">
      <div className="ln-qc-section-head"><strong>{<UiText zh={"AI 引擎"} />}</strong></div>
      {loading && <p className="ln-qc-muted" role="status">{<UiText zh={"正在读取 AI 引擎…"} />}</p>}
      {optionsError && <div className="ln-qc-error-line">
        <span>{<UiText zh={"没能加载 AI 引擎列表"} />}</span>
        <button type="button" className="ln-text-action" onClick={() => { void readOptions() }}>{<UiText zh={"重试"} />}</button>
      </div>}
      <div className="ln-qc-engines" role="radiogroup" aria-label={uiAttribute('AI 引擎')}>
        {cards.map(option => {
          const hint = engineHint(option)
          const selected = engine?.kind === option.kind
          return <button type="button" role="radio" aria-checked={selected} key={option.kind}
            className={`ln-qc-engine is-${option.kind}${selected ? ' is-selected' : ''}`}
            disabled={!option.usable || busy} onClick={() => chooseEngine(option)}>
            <span className="ln-qc-engine-mark" aria-hidden="true">{RUNTIME_MARKS[option.kind] ?? option.kind.slice(0, 1)}</span>
            <span className="ln-qc-engine-copy"><strong>{option.label}</strong>{hint && <small>{hint}</small>}</span>
            {option.kind === 'pi' && option.usable && <em className="ln-qc-engine-tag">{<UiText zh={"内置 · 就绪"} />}</em>}
            {selected && <Icon name="check" size={15}/>}
          </button>
        })}
      </div>
      {!loading && !optionsError && !anyUsable && <p className="ln-qc-muted">{<UiText zh={"还没有可用的 AI 引擎，可以先创建助手，稍后在「助手管理」里设置"} />}</p>}
    </section>
    <details className="ln-qc-more">
      <summary>
        <span>{<UiText zh={"更多选项（人设 / 工作目录）"} />}</span>
        <Icon name="down" size={14} className="ln-qc-chevron"/>
      </summary>
      <label className="ln-field"><span>{<UiText zh={"人设"} />}</span>
        <textarea aria-label={uiAttribute('人设')} rows={3} value={persona} disabled={busy}
          placeholder={uiAttribute('例如：帮我整理会议记录，先列待办，再写摘要')} onChange={event => { setPersona(event.target.value); edited() }}/>
      </label>
      <div className="ln-qc-workspace">
        <p className="ln-qc-workspace-line"><span>{uiAttribute('工作目录：{0}', workspace?.name || uiAttribute('LOOM 自带目录'))}</span>
          <button type="button" className="ln-text-action" disabled={busy || picking} onClick={() => { void chooseFolder() }}>{picking ? <UiText zh={"选择中…"} /> : <UiText zh={"更换"} />}</button>
          {workspace && <button type="button" className="ln-text-action" disabled={busy || picking} onClick={() => { setWorkspace(null); edited() }}>{<UiText zh={"恢复默认"} />}</button>}
        </p>
      </div>
    </details>
    {risky.length > 0 && <label className="ln-qc-check">
      <input type="checkbox" checked={acknowledged} disabled={busy} onChange={event => { setAcknowledged(event.target.checked); edited() }}/>
      <span>{<UiText zh={"我已了解这个引擎默认拥有较高权限"} />}</span>
    </label>}
    {error && <FormMessage error>{error}</FormMessage>}
    <footer className="ln-form-actions">
      {onCancel && <button type="button" className="ln-action" disabled={busy || picking} onClick={onCancel}>{<UiText zh={"取消"} />}</button>}
      <button type="submit" className="ln-action is-primary" disabled={blocked}>{busy ? <UiText zh={"创建中…"} /> : submitLabel ?? <UiText zh={"创建并开始对话"} />}</button>
    </footer>
  </form>
}
