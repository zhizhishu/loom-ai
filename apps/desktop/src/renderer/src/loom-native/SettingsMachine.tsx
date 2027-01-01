// LOOM 设置工作台「本机与运行」的四个分区：AI 引擎、插件与扩展、工作目录、设备。
//
// 本文件只有装配与展示，没有第二套业务状态：
// - 运行端读取走 `runtime-setup-service`（只读 `runtime.status.get` + `runtime.installations.list`），
//   检查/重新发现只在用户点按后显式调用；原生能力清单走 Host `workbench`。
// - 连接区的技能检查、导入提交、登记走 `capability-service`，MCP 走 Host `importMcp` + 精确 configDigest。
// - 设备区只读 `nodes-api` 上报的节点表，配对与撤销沿用 nodes-model 的 Owner/在途确认判定。
// 两条读取源失败时各自报错并保留已读到的数据；第一次读取失败不画成空列表或「未安装」。
// 这里不新增 Core 方法、不推断硬件/在线/当前设备、不写无法证实的来源声明。
//
// 文案：界面上每一处静态中文都是语言目录的 source key——组件内经 `useUiText` 的 `t`、组件外的
// 纯函数经 `uiAttribute`，英文值在 `locales/en.json`，所以中文界面与英文界面走同一份目录。
// Host 上报的动态值（状态码、RPC id、程序路径、节点与 CLI 事实）保持原样，不当文案改写。
import './settings-machine.css'
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { AdapterInstallation, ExecutionNodePairing, ExecutionNodeRecord, HostPlatformKey, SkillImportCandidate, SkillImportInspection, WorkspaceSelection } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { getInterfaceLanguage, uiAttribute, useUiText } from '../interface-language'
import { NODE_LIST_POLL_MS, nodeErrorCode } from '../nodes-api'
import {
  applyListResult,
  canConfirmRevoke,
  cliPresentation,
  currentRevokeTarget,
  deviceMatchesFilter,
  deviceScreenCapability,
  type DeviceFilter,
  listFailureDetail,
  newOnlineNodes,
  nodeMeta,
  nodeTime,
  pairFailure,
  pairLifetimeCopy,
  pairingCommand,
  remoteNodes,
  revokeFailure,
  roleLabel,
  runSummary,
  statusLabel,
  type NodeListState,
  type NodePlatform
} from '../nodes-model'
import { runtimeInstallGuide } from '../runtime-install-guide'
import { ChoiceMenu, FormMessage, SurfaceDialog } from './Controls'
import { Icon } from './icons'
import { createCapabilityPort } from './capability-service'
import { hostFeatureError, type NativeCapability, type NativeCatalog, type NativeKind, type NativePreview } from './host-services'
import { CapabilityHubPanel, type CapabilityHubKind } from './CapabilityHubPanels'
import { McpConnections } from './McpConnections'
import { PluginMarketplace } from './PluginMarketplace'
import { discoveryExplanation, discoveryFailure, hookRiskWarning, sourceExplanation, sourceStateLabel } from './native-source-presentation'
import { PairedDevicesSection, pairedDevicesPort } from './PairedDevicesSection'
import { readMcpConnections } from './mcp-service'
import { RuntimeConnectionSettings } from './RuntimeConnectionSettings'
import { Avatar } from './Avatar'
import { ComposerModelPicker, type ComposerModelCatalog, type RuntimeSaved } from './ComposerModelPicker'
import { ownerAdminPort, settingsPortKey } from './settings-navigation'
import type { AgentProfile } from './types'
import {
  createRuntimeSetupPort,
  type ProductRuntimeKind,
  type RuntimeProgramCard,
  type RuntimeSetupRead,
  type RuntimeSetupState
} from './runtime-setup-service'
import { WorkspaceManager } from './WorkspaceManager'
import './plan-a-devices.css'
import './settings-workspace.css'

/** 四个 CLI 对应四种 Core 引擎；内置和外部 Pi 共用一个连接。
 * installable 只表示提供接入指引，是否可用仍以部署选择和平台策略为准。 */
const PI_RUNTIME = { value: 'pi', label: 'Pi', mark: 'π', installable: true } as const
export const RUNTIMES = [
  { value: 'claude-code-cli', label: 'Claude Code', mark: 'm14 2-11 12h7l-1 8 12-13h-8z', installable: true },
  { value: 'codex-cli', label: 'Codex', mark: 'M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3', installable: true },
  { value: 'deepseek-harness', label: 'DSH', mark: 'M2 12h5l3-9 4 18 3-9h5', installable: true },
  PI_RUNTIME
] as const

const KIND_LABEL: Record<NativeKind, string> = { skill: 'Skills', mcp: 'MCP', rule: '规则', hook: 'Hooks' }
const KIND_ICON: Record<NativeKind, 'bulb' | 'globe' | 'file' | 'branch'> = { skill: 'bulb', mcp: 'globe', rule: 'file', hook: 'branch' }

const STATUS: Record<RuntimeSetupState, string> = {
  verified: '检查通过',
  check_pending: '正在检查',
  found_unverified: '已发现 · 待检查',
  missing: '未安装',
  authentication_required: '需要登录',
  incompatible: '版本待处理',
  needs_attention: '需要处理',
  disabled: '已停用',
  policy_disabled: '已禁用',
  platform_unsupported: '当前平台不支持',
  unknown: '未确认'
}

type RuntimeEntry = (typeof RUNTIMES)[number]

/** Core 已按部署选择筛过的引擎才出现在设置面。读取尚未成功时没有事实可筛，
 * 四个已知引擎保留成加载/未确认卡片，而不是无声消失。 */
export function visibleRuntimeEntries(runtime: RuntimeSetupRead | null): readonly RuntimeEntry[] {
  if (runtime?.status !== 'ready') return RUNTIMES
  return RUNTIMES.filter(entry => runtime.cards.some(card => card.runtimeKind === entry.value && card.deploymentSelected))
}

/** 已选择部署但本机没有入口，是「已启用」和「未安装」两件事，不是一个笼统的「找不到」。
 * 被策略禁用或平台不支持的引擎保留自己的状态，不能变成安装提示。 */
export function runtimeNeedsInstall(card: Pick<RuntimeProgramCard, 'deploymentSelected' | 'setupState'> | undefined): boolean {
  return card?.deploymentSelected === true && card.setupState === 'missing'
}

export function runtimeStateLabel(
  card: Pick<RuntimeProgramCard, 'deploymentSelected' | 'setupState'> | undefined,
  detected: boolean,
  loading: boolean
): string {
  if (runtimeNeedsInstall(card)) return uiAttribute('已启用·未安装')
  if (loading && !card) return uiAttribute('正在读取…')
  if (!card) return detected ? uiAttribute('已发现 · 待检查') : uiAttribute('尚未确认')
  // 只翻译本文件认识的 setupState：Host 上报的未知/未来状态（含 `constructor`、`__proto__`
  // 这类原型键）原样显示，既不丢给译表，也不冒充某一个已知状态。
  return Object.hasOwn(STATUS, card.setupState)
    ? uiAttribute(STATUS[card.setupState])
    : card.setupState
}

/** 仅为可选的外部程序提供官方指南，不执行命令。 */
export function RuntimeInstallHint({ runtimeKind, platform }: { runtimeKind: ProductRuntimeKind; platform: HostPlatformKey | null }) {
  const t = useUiText()
  const guide = runtimeInstallGuide(runtimeKind, platform)
  return <div className="ln-runtime-install-hint" data-runtime-install-hint={runtimeKind}>
    <p>{runtimeKind === 'pi'
      ? t('按官方指南安装 Pi 1.8.0 或更高版本，再在「连接设置」里选择程序路径')
      : runtimeKind === 'deepseek-harness'
        ? t('按官方指南安装 DSH，完成后点「重新发现」')
        : t('按官方指南安装。LOOM 不代为下载，也不内置该引擎；完成后点「重新发现」。')}</p>
    {guide && <a className="ln-runtime-install-guide-link" href={guide.docs} target="_blank" rel="noopener noreferrer">{t('打开官方安装指南')}<span aria-hidden="true">↗</span></a>}
    {guide?.command && <div className="ln-runtime-install-command"><span aria-hidden="true">$</span><code>{guide.command}</code></div>}
  </div>
}

export type SettingsMachineProps = {
  environment: BusinessEnvironment
  theme: 'day' | 'night'
  threadId?: string
  modelAgent?: AgentProfile
  onRuntimeSaved?: RuntimeSaved
  /** 重新读取主机侧变化（能力、运行端）并刷新会话。 */
  onChanged(): void
}

/** 工作目录：直接把既有工作区管理面板内嵌进分区，不再套一层对话框。 */
export function WorkspaceDirectorySection({ environment, theme, onStart }: {
  environment: BusinessEnvironment; theme: 'day' | 'night'; onStart(value: WorkspaceSelection): void
}) {
  return <WorkspaceManager embedded environment={environment} theme={theme} onStart={onStart} onClose={() => undefined}/>
}

function DiscoveryHomeControl({ workbench, currentRoot, theme, onApplied, label, disabled }: {
  workbench: BusinessEnvironment['workbench']; currentRoot?: string; theme: 'day' | 'night'
  onApplied(): Promise<void>; label: string; disabled?: boolean
}) {
  const t = useUiText()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState('')
  const [notice, setNotice] = useState('')
  const acting = useRef(false)
  if (!workbench?.setNativeDiscoveryHome) return null
  const apply = async (root: string | null) => {
    if (acting.current || !workbench.setNativeDiscoveryHome) return
    acting.current = true
    setSaving(true); setProblem(''); setNotice('')
    try {
      const result = await workbench.setNativeDiscoveryHome(root)
      if ((root === null && result.mode !== 'auto') || (root !== null && (result.mode !== 'custom' || !result.admitted))) {
        throw new Error(t('主机没有确认目录更改，请重新设置。'))
      }
      await onApplied()
      setOpen(false)
      setNotice(result.admitted ? t('扫描目录已更新') : t('已恢复自动识别，暂未找到可读取的家目录。'))
    } catch (cause) {
      setProblem(discoveryFailure(cause))
    } finally {
      acting.current = false; setSaving(false)
    }
  }
  return <>
    <button type="button" className="ln-action" disabled={disabled || saving} onClick={() => { setDraft(currentRoot ?? ''); setProblem(''); setNotice(''); setOpen(true) }}>{label}</button>
    {notice && <small role="status">{notice}</small>}
    <SurfaceDialog open={open} title={t('扫描目录')} theme={theme} onClose={() => { if (!saving) setOpen(false) }} className="ln-room-dialog ln-settings-dialog">
      <div className="ln-room-content ln-discovery-home">
        <label>{t('主机上的家目录')}<input value={draft} onChange={event => setDraft(event.target.value)} placeholder={t('输入已存在的绝对路径')} autoComplete="off" disabled={saving}/></label>
        <p className="ln-native-help">{t('只读取四个客户端的配置，不会改动原文件。')}</p>
        {problem && <FormMessage>{problem}</FormMessage>}
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" disabled={saving} onClick={() => { void apply(null) }}>{t('恢复自动识别')}</button>
          <button type="button" className="ln-action is-primary" disabled={saving || !draft.trim()} onClick={() => { void apply(draft.trim()) }}>{t('使用此目录')}</button>
        </footer>
      </div>
    </SurfaceDialog>
  </>
}

/** 展开只改变这一行的可见性；焦点留在原按钮，Tab 直接进入详情中的操作。 */
function MachineDisclosure({ mark, name, status, connected, online, subtitle, children }: {
  mark: ReactNode; name: string; status: string; connected?: boolean; online?: boolean
  subtitle?: ReactNode; children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  return <>
    <button type="button" className="ln-machine-summary" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
      {mark}
      <span className="ln-machine-name">
        <strong>{name}</strong>
        <span className={`ln-external-state${connected || online ? ' is-connected' : ''}`} data-online={online}>{status}</span>
        {subtitle && <small>{subtitle}</small>}
      </span>
      <Icon name="down" size={16} className="ln-machine-chevron"/>
    </button>
    <div id={id} className="ln-machine-detail" hidden={!open}>{children}</div>
  </>
}

function runtimeLocked(card: RuntimeProgramCard | undefined) {
  return !card?.deploymentSelected || card.setupState === 'policy_disabled'
    || card.setupState === 'platform_unsupported' || card.setupState === 'disabled'
}

/** 可选条件与不可选原因走同一条分支，只用已读取的安装快照，不探测或打开模型目录。 */
function settingsModelCatalog(runtime: RuntimeSetupRead | null, card: RuntimeProgramCard | undefined,
  installation: AdapterInstallation | undefined): ComposerModelCatalog {
  const unavailable = (error: string): ComposerModelCatalog => ({ status: 'error', models: [], error })
  if (!runtime) return { status: 'loading', models: [] }
  if (runtime.status === 'error') return unavailable(runtime.message || uiAttribute('模型目录暂不可用'))
  if (!card?.deploymentSelected || card.setupState === 'disabled') return unavailable(uiAttribute('这个引擎已停用。'))
  if (runtimeLocked(card)) return unavailable(uiAttribute('{0} · {1}', uiAttribute('AI 引擎'), runtimeStateLabel(card, false, false)))
  if (installation && !installation.enabled) return unavailable(uiAttribute('该安装已停用'))
  if (card.setupState === 'missing' || installation?.pathState === 'path_missing') return unavailable(uiAttribute('尚未检测到可执行入口。'))
  if (card.setupState !== 'verified') return unavailable(uiAttribute('{0} · {1}', uiAttribute('未验证'), checkLabel(card, false, false)))
  if (!installation || installation.pathState !== 'valid') return unavailable(uiAttribute('暂无可确认的程序路径'))
  if (installation.installationClass !== 'managed_default' || installation.authScope !== 'default') {
    return unavailable(getInterfaceLanguage() === 'en'
      ? 'Use the default managed installation and account to select a model.'
      : '请切换到默认受管安装和默认账号后再选择模型。')
  }
  const status = installation.modelCatalog?.status
  if (status !== 'fresh') return unavailable(status === 'unavailable' ? uiAttribute('模型目录暂不可用')
    : uiAttribute('{0} · {1}', uiAttribute('模型目录'), uiAttribute('等待刷新')))
  const models = installation.snapshot?.models
  if (!models?.length) return unavailable(uiAttribute('当前没有可编辑的模型目录；如果智能体已准备好，将使用它的默认模型。'))
  return { status: 'ready', models }
}

function checkLabel(card: RuntimeProgramCard | undefined, detected: boolean, loading: boolean) {
  if (card?.setupState === 'found_unverified') {
    if (card.authentication.required) return uiAttribute('需要登录')
    if (card.check.failure || card.check.progress.kind === 'attempted' && card.check.progress.status === 'failed') return uiAttribute('检查失败')
  }
  return runtimeStateLabel(card, detected, loading)
}

/** 换主机或失去主机管理权限时，旧的检查结果、确认框和模型菜单不能沿用。 */
export function RuntimeSection(props: SettingsMachineProps & {
  onConnections(runtime?: ProductRuntimeKind): void; onManageAssistants(): void
}) {
  const { environment } = props
  const canManage = Boolean(environment.desktop || ownerAdminPort(environment.admin))
  return <RuntimeSettings key={`${settingsPortKey(environment.client)}:${canManage}`} {...props} canManage={canManage}/>
}

function RuntimeSettings({ environment, theme, threadId, onChanged, onManageAssistants, modelAgent, onRuntimeSaved, canManage }:
  SettingsMachineProps & { onManageAssistants(): void; canManage: boolean }) {
  const t = useUiText()
  const runtimePort = useMemo(() => createRuntimeSetupPort(environment.client), [environment.client])
  const workbench = canManage ? environment.workbench : undefined
  const [runtime, setRuntime] = useState<RuntimeSetupRead | null>(null)
  const [catalog, setCatalog] = useState<NativeCatalog | null>(null)
  const [catalogError, setCatalogError] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pendingCheck, setPendingCheck] = useState<ProductRuntimeKind | 'rescan' | null>(null)
  const [connectionRuntime, setConnectionRuntime] = useState<ProductRuntimeKind | null>(null)
  const generation = useRef(0)
  // 同步的互斥位：按钮的 disabled 要等一次渲染，重复点按不能发出第二个真实检查。
  const acting = useRef(false)

  const load = useCallback(async () => {
    const ticket = ++generation.current
    setLoading(true)
    const [runtimeRead, catalogRead] = await Promise.allSettled([
      runtimePort.read(),
      workbench ? workbench.catalog(threadId) : Promise.resolve(null)
    ])
    if (ticket !== generation.current) return
    setRuntime(runtimeRead.status === 'fulfilled'
      ? runtimeRead.value
      : { status: 'error' as const, code: 'runtime_read_failed', message: hostFeatureError(runtimeRead.reason) })
    if (catalogRead.status === 'fulfilled') {
      setCatalog(catalogRead.value)
      setCatalogError('')
    } else {
      // 清单这次没读到：保留上一次读到的清单，只单独报这次的失败。
      setCatalogError(discoveryFailure(catalogRead.reason))
    }
    setLoading(false)
  }, [runtimePort, workbench, threadId])

  useEffect(() => {
    void load()
    return () => { generation.current++ }
  }, [load])

  const pending = runtime?.status === 'ready' && runtime.cards.some(card => card.deploymentSelected && card.setupState === 'check_pending')
  useEffect(() => {
    if (!pending || busy || loading) return
    let ended = false, reading = false
    const timer = setInterval(async () => {
      if (reading || acting.current || (typeof document !== 'undefined' && document.hidden)) return
      const ticket = generation.current
      reading = true
      try {
        const value = await runtimePort.read()
        if (!ended && !acting.current && ticket === generation.current) setRuntime(value)
      } finally { reading = false }
    }, 1800)
    return () => { ended = true; clearInterval(timer) }
  }, [pending, busy, loading, runtimePort])

  const checkName = RUNTIMES.find(row => row.value === pendingCheck)?.label
  const runCheck = async () => {
    const current = pendingCheck
    if (!canManage || !current || acting.current || loading || (current !== 'rescan' && !canCheck(current))) return
    acting.current = true
    const ticket = ++generation.current
    setBusy(true); setError(''); setNotice('')
    try {
      const result = current === 'rescan' ? await runtimePort.rescan() : await runtimePort.probe(current)
      if (generation.current !== ticket) return
      if (result.status === 'rejected') throw new Error(result.message)
      setPendingCheck(null)
      const label = checkName ?? ''
      setNotice('requested' in result.value ? t('已让这台电脑重新查找引擎')
        : result.value.ready ? t('{0} 本次检查通过', label)
          : result.value.outcome === 'deferred' ? t('{0} 检查已过期，请重新检查', label) : t('{0} 本次检查未通过', label))
      await load()
    } catch (cause) {
      // 失败留在对话框里，用户可以直接重试或取消，不丢这次动作的身份。
      if (generation.current === ticket) setError(hostFeatureError(cause))
    } finally {
      acting.current = false
      setBusy(false)
    }
  }

  const cards = runtime?.status === 'ready' ? runtime.cards : []
  const pi = cards.find(row => row.runtimeKind === 'pi')
  const installations = runtime?.status === 'ready' ? runtime.installations : []
  const installationFor = (card: RuntimeProgramCard | undefined) => installations.find(row =>
    row.id === card?.installation.installationId && row.adapterKind === card.runtimeKind)
  const externalPi = installations.find(row => row.adapterKind === 'pi' && row.installationClass === 'custom' && row.enabled && row.pathState === 'valid')
  const canCheck = (kind: ProductRuntimeKind) => {
    const card = cards.find(row => row.runtimeKind === kind)
    return canManage && !runtimeLocked(card) && card?.discovery.status === 'found'
      && (card.platformAdmission?.status === 'qualified' || card.platformAdmission?.status === 'preview')
      && card.setupState !== 'check_pending' && card.setupState !== 'missing'
  }

  const engineRow = (entry: RuntimeEntry, builtin = false) => {
    const kind = entry.value
    const card = cards.find(row => row.runtimeKind === kind)
    const external = kind === 'pi' && !builtin
    // 外部 Pi 只展示独立的路径证据或自定义安装。产品级检查始终属于当前 Pi，不能复制到外部行。
    const current = external ? undefined : card
    const installation = external ? externalPi : installationFor(current)
    const program = !current && !builtin && !catalogError ? catalog?.programs.find(row => row.kind === kind) : undefined
    const detected = program?.detected && program.enabled !== false && program.pathState !== 'path_missing'
      && (!external || program.evidence === 'path-metadata')
    const locked = runtimeLocked(card)
    const status = external && (!card || !locked)
      ? runtimeStateLabel(undefined, Boolean(externalPi || detected), loading)
      : checkLabel(card, Boolean(detected), loading)
    const custom = builtin && installation?.installationClass === 'custom'
    const label = builtin ? (custom ? t('当前 Pi') : t('内置引擎 · Pi')) : external ? t('外部 Pi') : entry.label
    const version = current?.reportedVersion
    const subtitle = builtin && (runtime === null || current?.setupState === 'verified')
      ? t('LOOM 自带 Pi · 开箱即用') : version
    const model = installation?.memberRuntimeDefaults?.model
    const path = current?.discovery.executablePath || installation?.executablePath || (detected && program?.executablePath)
    const attempted = current?.check.lastAttemptedAt
    const result = current?.setupState === 'check_pending' ? undefined : current
    const diagnostic = result?.check.failure?.code || result?.discovery.diagnosticCode
    const detail = result?.check.failure?.summary || result?.presentation.detail
    return <MachineDisclosure name={label} status={status} connected={current?.setupState === 'verified'}
      subtitle={custom ? t('外部 Pi') : subtitle}
      mark={<span aria-hidden="true" className={`ln-runtime-mark is-${kind}`}>
        {kind === 'pi' ? entry.mark : <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={entry.mark}/></svg>}
      </span>}>
      {detail && <p>{detail}</p>}
      {diagnostic && diagnostic !== detail && <p>{diagnostic}</p>}
      {builtin && <p>{t('版本')} · {version ?? t('尚未核验')} · {t('模型')} · {installation?.snapshot?.models?.length ?? '—'}</p>}
      {model?.mode === 'explicit' && <p>{t('引擎默认')} · {model.modelId}</p>}
      <p>{path ? <>{t('程序路径')} · {path}</> : t('暂无可确认的程序路径')}</p>
      {attempted && <p>{t('最近检查')} · <time dateTime={attempted}>{attempted}</time></p>}
      {external && !locked && canManage && <p>{t('在「连接设置 › 高级选项」选择外部 Pi 路径。')}</p>}
      {canManage && (!locked || (builtin && runtime?.status !== 'ready')) && <div className="ln-runtime-actions">
        <button type="button" className="ln-action" disabled={busy || loading || locked} aria-label={t('{0} 连接设置', external ? label : entry.label)} onClick={() => setConnectionRuntime(kind)}>{t('连接设置')}</button>
        {!external && <button type="button" className="ln-action" disabled={busy || loading || !canCheck(kind)}
          data-testid={builtin ? 'runtime-check-pi' : undefined} aria-label={builtin ? t('检查当前 Pi') : t('检查 {0}', entry.label)}
          onClick={() => { setError(''); setPendingCheck(kind) }}>{builtin ? t('检查当前 Pi') : t('检查')}</button>}
      </div>}
    </MachineDisclosure>
  }

  const modelCard = cards.find(row => row.runtimeKind === modelAgent?.runtimeConfiguration?.adapterKind)
  return <>
    {modelAgent?.runtimeConfiguration && modelAgent.executionAvailability?.location !== 'remote' && onRuntimeSaved && <section id="settings-model" className="ln-settings-rows ln-settings-inset" aria-label={t('当前助手的模型')}>
      <div className="ln-external-heading"><div className="ln-discovery-actions"><Avatar agent={modelAgent} size={22}/><strong>{t('{0} 的模型', modelAgent.displayName)}</strong></div>
        <div className="ln-discovery-actions"><ComposerModelPicker key={modelAgent.agentId} client={environment.client}
          agent={modelAgent} theme={theme} onSaved={onRuntimeSaved} onUnconfirmed={onChanged} surface="settings" onRetry={() => { if (!busy && !loading) void load() }}
          catalog={loading || busy ? { status: 'loading', models: [] } : settingsModelCatalog(runtime, modelCard, installationFor(modelCard))}/></div>
      </div>
    </section>}
    {(runtime?.status !== 'ready' || pi?.deploymentSelected) && <section className="ln-settings-rows ln-settings-inset" id="settings-pi" data-testid="runtime-builtin" aria-label={t('内置引擎')}>
      {engineRow(PI_RUNTIME, true)}
    </section>}
    <section className="ln-settings-rows ln-settings-inset" id="settings-engines" data-testid="runtime-external" aria-label={t('外部引擎')}>
      <div className="ln-external-heading">
        <h3>{t('外接引擎')}</h3>
        {canManage && <div className="ln-discovery-actions">
          <button type="button" className="ln-action" disabled={busy || loading} onClick={() => { setError(''); setPendingCheck('rescan') }}><Icon name="refresh" size={14}/>{t('刷新')}</button>
          <DiscoveryHomeControl workbench={workbench} currentRoot={catalog?.home?.root} theme={theme} label={t('扫描目录')} disabled={busy || loading}
            onApplied={async () => { setCatalog(null); await load() }}/>
        </div>}
      </div>
      {runtime?.status === 'error' && <FormMessage>{runtime.message} <button type="button" className="ln-action" disabled={busy || loading} onClick={() => { void load() }}>{t('重新读取')}</button></FormMessage>}
      {catalogError && <FormMessage>{catalogError}</FormMessage>}
      {notice && <FormMessage>{notice}</FormMessage>}
      <div>{visibleRuntimeEntries(runtime).map(entry =>
        <div className="ln-external-row" key={entry.value} data-runtime={entry.value}>{engineRow(entry)}</div>
      )}</div>
      <div id="settings-model-help" className="ln-native-next">
        <strong>{t('为助手选择引擎和模型')}</strong>
        <button type="button" className="ln-action" onClick={onManageAssistants}>{t('管理助手')}</button>
      </div>
    </section>
    <SurfaceDialog
      open={pendingCheck !== null}
      title={pendingCheck === 'rescan' ? t('重新发现 AI 引擎？') : checkName ? t('检查 {0}', checkName) : t('检查这个引擎？')}
      description={t('只在已连接的电脑上检查，不会发送任务或更换模型')}
      theme={theme}
      onClose={() => { if (!busy) setPendingCheck(null) }}
      className="ln-room-dialog ln-settings-dialog">
      <div className="ln-room-content">
        <p className="ln-native-help">{pendingCheck === 'rescan'
          ? t('查找程序可能会读取终端环境变量，不会修改客户端设置')
          : t('检查会启动程序，可能使用已登录的账号、加载扩展或运行已有的 Hook 命令')}</p>
        {error && <FormMessage error>{error}</FormMessage>}
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" disabled={busy} onClick={() => setPendingCheck(null)}>{t('取消')}</button>
          <button type="button" className="ln-action is-primary" data-testid="runtime-check-start" disabled={busy || loading || !pendingCheck || (pendingCheck !== 'rescan' && !canCheck(pendingCheck))} onClick={() => { void runCheck() }}>{busy ? t('正在检查…') : t('开始检查')}</button>
        </footer>
      </div>
    </SurfaceDialog>
    {connectionRuntime && <RuntimeConnectionSettings
      key={connectionRuntime}
      environment={environment}
      runtimeKind={connectionRuntime}
      theme={theme}
      onClose={() => { setConnectionRuntime(null); void load(); onChanged() }}/>}
  </>
}

/** 一次导入检查的身份：`id` 同时是技能导入的 commandId 与规则/hook 的条目后缀，
 * 重试复用同一个身份，取消不产生任何写入。 */
type ImportReview = {
  item: NativeCapability
  id: string
  inspection?: SkillImportInspection
  preview?: NativePreview
  configDigest?: string
}

function importRequestId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  } catch {
    /* 老运行时没有 randomUUID 时退回到时间戳，仍然是这一次导入的唯一身份。 */
  }
  return `native-import-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** Core 的检查入口是技能目录；来源里若写明 SKILL.md，只去掉这个文件名，其余路径原样上行。 */
function skillFolder(sourcePath: string): string {
  return sourcePath.trim().replace(/[\\/]SKILL\.md$/iu, '')
}

/** 检查结果必须属于刚才那条来源：路径分隔符与结尾斜杠归一，不做大小写猜测。 */
function sameSource(left: string, right: string): boolean {
  const normalize = (value: string) => value.trim().replace(/[\\/]+/gu, '/').replace(/\/+$/u, '')
  return normalize(left) === normalize(right)
}

/** 主机脱敏后的 MCP 定义摘要：只用 Host 给的字段说清楚要导入什么，不重建任何凭据。 */
function maskedSummary(masked: NonNullable<NativeCapability['masked']>): string {
  const parts: string[] = []
  if (masked.urlOrigin) parts.push(masked.urlOrigin)
  if (masked.command) parts.push(masked.command)
  if (typeof masked.argsCount === 'number') parts.push(uiAttribute('{0} 个参数', masked.argsCount))
  if (typeof masked.envCount === 'number') parts.push(uiAttribute('{0} 个环境变量', masked.envCount))
  return parts.join(' · ')
}

/** 内置技能冲突的同一句话：提交前的本地拒绝、禁用按钮的说明都从这里来。 */
const OFFICIAL_CONFLICT_MESSAGE = '这个名字属于 LOOM 内置技能，导入不能覆盖。'

/**
 * 一个待导入候选：正常可点；`official_conflict` 时按钮禁用，但冲突原因必须随候选一起可见，
 * 并通过 aria-describedby/title 接到按钮上，不能只留在提交时才抛出的错误里。
 */
export function CapabilityImportCandidate({ candidate, busy, index, onCommit }: {
  candidate: SkillImportCandidate
  busy: boolean
  index: number
  onCommit(name: string): void
}): React.JSX.Element {
  const t = useUiText()
  const officialConflict = candidate.importAction === 'official_conflict'
  const conflictId = `capability-import-conflict-${index}`
  return <div className="ln-native-import-choice">
    <div>
      <strong>{candidate.name}</strong>
      <p>{candidate.description}</p>
      <small>{t('{0} 个文件 · {1} 字节', candidate.fileCount, candidate.totalBytes)}</small>
      {officialConflict && <div id={conflictId}><FormMessage error>{t(OFFICIAL_CONFLICT_MESSAGE)}</FormMessage></div>}
    </div>
    <button
      type="button"
      className="ln-action is-primary"
      disabled={busy || officialConflict}
      title={officialConflict ? t(OFFICIAL_CONFLICT_MESSAGE) : undefined}
      aria-describedby={officialConflict ? conflictId : undefined}
      onClick={() => onCommit(candidate.name)}>
      {candidate.importAction === 'update' ? t('确认更新这个版本') : t('确认导入')}
    </button>
  </div>
}

const PLUGIN_SEGMENTS = { market: '发现市场', installed: '已安装与配置', mcp: '工具连接' } as const
const LIBRARIES = { skill: '技能 Skill', rule: '规则 Rules', hook: '钩子 Hooks' } as const
type PluginTab = CapabilityHubKind | 'market' | 'mcp' | 'import'
const isLibrary = (tab: PluginTab): tab is CapabilityHubKind => Object.hasOwn(LIBRARIES, tab)

/** 连接：客户端已声明的能力目录（技能/MCP/规则/Hook）加 MCP 连接本身。
 * 导入是三个显式步骤——检查原来源与摘要、用户确认、才写入；任何一步失败都不落盘。 */
export function ConnectionsSection({ environment, theme, threadId, onChanged, onDirtyChange, initialRuntime, searchJump, onManageAssistants }: SettingsMachineProps & {
  onDirtyChange(dirty: boolean): void
  onManageAssistants?(): void
  searchJump?: { selector: string } | null
  /** 「运行端」的「查看能力」带进来的引擎，作为初始筛选。 */
  initialRuntime?: ProductRuntimeKind | null
}) {
  const t = useUiText()
  const client = environment.client
  const workbench = environment.workbench
  const canManageConnections = Boolean(environment.desktop || ownerAdminPort(environment.admin))
  const capabilityPort = useMemo(() => createCapabilityPort(client), [client])
  const [catalog, setCatalog] = useState<NativeCatalog | null>(null)
  const [discoveryError, setDiscoveryError] = useState('')
  const [loading, setLoading] = useState(true)
  const [kind, setKind] = useState<NativeKind>('skill')
  const [query, setQuery] = useState('')
  const [runtimeFilter, setRuntimeFilter] = useState<string>(initialRuntime ?? 'all')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [review, setReview] = useState<ImportReview | null>(null)
  const [imported, setImported] = useState<readonly string[]>([])
  const [tab, setTab] = useState<PluginTab>(initialRuntime ? 'import' : 'skill')
  const [library, setLibrary] = useState<CapabilityHubKind>('skill')
  const [createRequest, setCreateRequest] = useState<{ handled(): void } | null>(null)
  const [handledJump, setHandledJump] = useState<typeof searchJump>(null)
  const [pendingTab, setPendingTab] = useState<PluginTab | null>(null)
  const [mcpDirty, setMcpDirty] = useState(false)
  const generation = useRef(0)
  const mutationEpoch = useRef(0)
  // 同步互斥位：一次只允许一条检查或导入在飞，重复点按不会发第二次请求。
  const acting = useRef(false)
  // 已经提交成功的技能身份：写失败后重试复用，不换新 id 再创建一次。
  const registered = useRef(new Map<string, string>())

  useEffect(() => { setRuntimeFilter(initialRuntime ?? 'all') }, [initialRuntime])
  const switchTab = (next: PluginTab) => {
    setHandledJump(searchJump)
    if (isLibrary(next)) setLibrary(next)
    setTab(next)
  }
  const openTab = (next: PluginTab) => {
    if (busy) return
    if (mcpDirty && tab !== next) setPendingTab(next)
    else switchTab(next)
  }
  const createCapability = () => {
    if (busy || tab === 'mcp') return
    switchTab(library)
    setCreateRequest({ handled: () => setCreateRequest(null) })
  }
  useEffect(() => { onDirtyChange(mcpDirty) }, [mcpDirty, onDirtyChange])
  useEffect(() => () => { onDirtyChange(false) }, [onDirtyChange])

  const load = useCallback(async () => {
    const ticket = ++generation.current
    setLoading(true); setDiscoveryError('')
    try {
      if (!workbench) throw new Error(uiAttribute('暂时读不到这台电脑上的工具和技能'))
      const resources = await workbench.catalog(threadId)
      if (ticket !== generation.current) return
      setCatalog(resources)
    } catch (cause) {
      // 读失败不画成空名单：保留上一次读到的清单，只报这一次的失败。
      if (ticket === generation.current) setDiscoveryError(discoveryFailure(cause))
    } finally {
      if (ticket === generation.current) setLoading(false)
    }
  }, [workbench, threadId])

  useEffect(() => {
    if (tab !== 'import') return
    void load()
    return () => { generation.current++; mutationEpoch.current++ }
  }, [load, tab])

  const verifySource = async (item: NativeCapability) => {
    if (!workbench || !catalog) throw new Error(t('扫描目录已更改，请重新扫描。'))
    const fresh = await workbench.catalog(threadId)
    if (fresh.home?.root !== catalog.home?.root || !fresh.items.some(row =>
      row.sourceId === item.sourceId && row.digest === item.digest && row.sourcePath === item.sourcePath)) {
      throw new Error(t('扫描目录或原文件已更改，请重新扫描。'))
    }
  }

  const inspect = async (item: NativeCapability) => {
    if (acting.current || !workbench || imported.includes(item.sourceId) || (item.kind === 'mcp' && !canManageConnections)) return
    const ticket = mutationEpoch.current
    acting.current = true
    setBusy(true); setError(''); setNotice('')
    try {
      await verifySource(item)
      let next: ImportReview = { item, id: importRequestId() }
      if (item.kind === 'skill') {
        const folder = skillFolder(item.sourcePath)
        if (!folder) throw new Error(t('找不到这个技能的文件夹'))
        const inspection = await capabilityPort.inspectSkill(folder)
        if (!sameSource(inspection.sourcePath, folder)) throw new Error(t('技能文件夹已更改，请刷新后重试'))
        if (!inspection.candidates.length) {
          throw new Error(inspection.rejectedCandidates[0]?.message || t('没找到可导入的技能'))
        }
        next = { ...next, inspection }
      } else if (item.kind === 'mcp') {
        const config = await readMcpConnections(client)
        if (config.status !== 'ready') throw new Error(config.message)
        next = { ...next, configDigest: config.configDigest }
      } else {
        const preview = await workbench.preview(item.sourceId, item.digest, threadId)
        // 预览必须对应这条来源与这个摘要；对不上宁可拒绝，也不保存别处的正文。
        if (preview.sourceId !== item.sourceId || preview.digest !== item.digest) throw new Error(t('预览和原文件不一致，请刷新后重试'))
        next = { ...next, preview }
      }
      if (ticket === mutationEpoch.current) setReview(next)
    } catch (cause) {
      if (ticket === mutationEpoch.current) setError(hostFeatureError(cause))
    } finally {
      acting.current = false
      if (ticket === mutationEpoch.current) setBusy(false)
    }
  }

  const commit = async (candidateName?: string) => {
    const frozen = review
    if (!frozen || !workbench || acting.current || imported.includes(frozen.item.sourceId) || (frozen.item.kind === 'mcp' && !canManageConnections)) return
    const ticket = mutationEpoch.current
    acting.current = true
    setBusy(true); setError(''); setNotice('')
    try {
      await verifySource(frozen.item)
      if (frozen.item.kind === 'skill') {
        if (!frozen.inspection) throw new Error(t('没找到上次的结果，请重新检查'))
        const candidate = frozen.inspection.candidates.find(row => row.name === candidateName)
        if (!candidate) throw new Error(t('列表里找不到这个技能，请重新检查'))
        if (candidate.importAction === 'official_conflict') throw new Error(t(OFFICIAL_CONFLICT_MESSAGE))
        const key = `${frozen.id}:${candidate.name}`
        let skillId = registered.current.get(key) ?? null
        if (!skillId) {
          const result = await capabilityPort.commitSkill(frozen.inspection, {
            candidateName: candidate.name,
            expectedSkillVersion: candidate.existingSkillVersion,
            confirmUpdate: candidate.importAction === 'update',
            commandId: frozen.id
          })
          if (result.status !== 'applied') throw new Error(result.message || t('暂时无法确认是否导入成功，请刷新列表查看'))
          if (!result.skillId) throw new Error(t('导入后未返回技能编号，请先刷新能力库，避免重复导入'))
          skillId = result.skillId
          registered.current.set(key, skillId)
        }
        await capabilityPort.registerSkill(skillId)
      } else if (frozen.item.kind === 'mcp') {
        if (!frozen.configDigest) throw new Error(t('没能读取连接设置，请重新检查'))
        const result = await workbench.importMcp(frozen.item.sourceId, frozen.item.digest, frozen.configDigest, threadId)
        if (result.status === 'conflict') throw new Error(t('原文件或连接设置已更改，请重新检查后再导入'))
        if (result.status !== 'ok' || !result.serverId || result.enabled !== false || result.assignedAgentIds?.length) {
          throw new Error(t('请刷新列表，确认连接已停用且未分配给助手'))
        }
      } else {
        const preview = frozen.preview
        if (!preview?.available || preview.truncated || !preview.content?.text) throw new Error(t('内容不完整，无法导入'))
        const snippet = {
          id: `native-${frozen.id}`,
          name: frozen.item.name,
          body: preview.content.text,
          scope: 'cloud' as const,
          // 这行 note 写进 Core 的条目里，不是界面文案：固定中文模板，不随界面语言改写数据。
          note: `来自 ${RUNTIMES.find(row => row.value === frozen.item.runtime)?.label ?? frozen.item.runtime}`
        }
        if (frozen.item.kind === 'rule') await capabilityPort.putRule(snippet)
        else await capabilityPort.putHook(snippet)
      }
      if (ticket !== mutationEpoch.current) return
      setImported(current => current.includes(frozen.item.sourceId) ? current : [...current, frozen.item.sourceId])
      setReview(null)
      onChanged()
      setNotice(frozen.item.kind === 'mcp'
        ? t('连接已保存，请在「工具连接」启用后分配给助手。')
        : t('已加入能力库，可在「管理助手 › 能力」里勾选'))
    } catch (cause) {
      // 失败保留这次检查与身份：可以按同一份检查重试，或取消。
      if (ticket === mutationEpoch.current) setError(hostFeatureError(cause))
    } finally {
      acting.current = false
      if (ticket === mutationEpoch.current) setBusy(false)
    }
  }

  const items = catalog?.items ?? []
  const needle = query.trim().toLocaleLowerCase()
  const sources = catalog?.sources?.filter(item => runtimeFilter === 'all' || item.runtime === runtimeFilter)
  const filtered = items.filter(item => item.kind === kind
    && (runtimeFilter === 'all' || item.runtime === runtimeFilter)
    && `${item.name} ${item.sourcePath}`.toLocaleLowerCase().includes(needle))
  const countOf = (value: NativeKind): number | string => catalog
    ? items.filter(row => row.kind === value && (runtimeFilter === 'all' || row.runtime === runtimeFilter)).length
    : '—'
  const runtimeLabel = (value: string) => RUNTIMES.find(row => row.value === value)?.label ?? value
  const importHint = (item: NativeCapability): string => {
    if (item.kind === 'mcp') return t('导入后默认停用，请在「工具连接」启用。')
    if (item.kind !== 'hook') return t('导入后默认停用，可在助手的「能力」里勾选')
    if (item.importable) return t('导入不会运行命令。启用前请核对命令和生效范围。')
    return item.import?.reason === 'native_hook_contains_sensitive_fields'
      ? t('命令可能包含敏感信息，只能在原客户端使用')
      : t('这种 Hook 暂时只能在原客户端使用')
  }

  // 搜索仅展示并聚焦目标筛选，绝不代点、发起市场查询或丢弃正在填写的 MCP。
  const filterHit = searchJump && searchJump !== handledJump && Object.keys(LIBRARIES).some(value =>
    searchJump.selector === `[data-slot="plugin-${value}"]`)
  const segment = isLibrary(tab) ? 'installed' : tab
  const toolbar = (create: (() => void) | null) => <div className="ln-plugin-controls">
    <div className="ln-plugin-toolbar">
      <nav className="ln-segment-tabs ln-capability-tabs" aria-label={t('插件与扩展')}>
        {(Object.keys(PLUGIN_SEGMENTS) as (keyof typeof PLUGIN_SEGMENTS)[]).map(value => <button type="button" key={value}
          data-slot={`plugin-${value}`} data-testid={`plugins-${value}`} className={segment === value ? 'is-selected' : ''}
          aria-pressed={segment === value} disabled={busy} onClick={() => openTab(value === 'installed' ? library : value)}>
          {t(PLUGIN_SEGMENTS[value])}
        </button>)}
      </nav>
      <div className="ln-plugin-actions">
        <button type="button" className="ln-action is-primary" data-slot="plugin-create" data-testid="plugins-create"
          disabled={busy || !create} onClick={create ?? undefined}><Icon name="plus" size={14}/>{t('新建')}</button>
        <button type="button" className="ln-action" data-slot="plugin-import" data-testid="plugins-import"
          disabled={busy} aria-pressed={tab === 'import'} onClick={() => openTab('import')}>{t('从本机导入')}</button>
      </div>
    </div>
    {(isLibrary(tab) || filterHit) && <nav className="ln-plugin-filters" aria-label={t('已安装与配置')}>
      {(Object.keys(LIBRARIES) as CapabilityHubKind[]).map(value => <button type="button" key={value}
        data-slot={`plugin-${value}`} data-testid={`plugins-${value}`} aria-pressed={tab === value}
        disabled={busy} onClick={() => openTab(value)}>{t(LIBRARIES[value])}</button>)}
      <button type="button" disabled={busy} onClick={() => openTab('mcp')}>{t('已配 MCP')}<Icon name="right" size={12}/></button>
    </nav>}
  </div>
  return <>
    {tab !== 'mcp' && toolbar(createCapability)}
    {isLibrary(tab) && <CapabilityHubPanel key={tab} kind={tab} client={client} theme={theme} createRequest={createRequest} onChanged={onChanged}/>}
    {tab === 'market' && (canManageConnections
      ? <PluginMarketplace key={environment.desktop ? 'desktop' : environment.admin?.viewer?.userId} client={client} theme={theme}
          onChanged={onChanged} onManageAssistants={onManageAssistants} onOpenMcpTab={() => openTab('mcp')}/>
      : <p className="ln-native-help" role="status">{t('只有所有者可以浏览和安装市场插件。')}</p>)}
    {tab === 'mcp' && <McpConnections client={client} theme={theme} onChanged={onChanged} onDirty={setMcpDirty}
      renderToolbar={toolbar} canManage={canManageConnections} canProbe={canManageConnections} canAssign={canManageConnections}/>}
    {tab === 'import' && <section className="ln-settings-rows ln-settings-inset" aria-label={t('从本机导入')}>
      <div className="ln-panel-title">
        <div><h3>{t('从客户端选择')}</h3><small>{t('从已连接的电脑导入到 LOOM，不改动原文件')}</small></div>
        <div className="ln-discovery-actions">
          <button type="button" className="ln-action" disabled={busy || loading} onClick={() => { void load() }}><Icon name="refresh" size={14}/>{t('重新扫描')}</button>
          <DiscoveryHomeControl workbench={workbench} currentRoot={catalog?.home?.root} theme={theme} label={t('设置目录')} disabled={busy || loading}
            onApplied={async () => { mutationEpoch.current++; setReview(null); setCatalog(null); setImported([]); registered.current.clear(); setError(''); setNotice(''); await load() }}/>
        </div>
      </div>
      <div className="ln-native-filter">
        <ChoiceMenu
          value={runtimeFilter}
          choices={[{ value: 'all', label: t('全部 AI 引擎') }, ...RUNTIMES.map(row => ({ value: row.value, label: row.label }))]}
          label={t('筛选能力的 AI 引擎')}
          theme={theme}
          disabled={busy}
          onChange={setRuntimeFilter}/>
        <label className="ln-cap-search"><Icon name="search" size={14}/><input value={query} onChange={event => setQuery(event.target.value)} aria-label={t('搜索客户端里的能力')} placeholder={t('搜索名称、来源…')}/></label>
      </div>
      <nav className="ln-segment-tabs" aria-label={t('导入类型')}>
        {(['skill', 'mcp', 'rule', 'hook'] as const).map(value => <button type="button" key={value} className={kind === value ? 'is-selected' : ''} aria-pressed={kind === value} onClick={() => setKind(value)}>{t(KIND_LABEL[value])}<small>{countOf(value)}</small></button>)}
      </nav>
      {error && <FormMessage error>{error}</FormMessage>}
      {notice && <FormMessage>{notice}</FormMessage>}
      {discoveryError && <FormMessage><span className="ln-discovery-note">{catalog
        ? t('暂时读不到客户端配置，先显示上次的结果：{0}', discoveryError)
        : t('暂时读不到客户端配置：{0}', discoveryError)}</span></FormMessage>}
      {loading && !catalog && <p className="ln-inspector-empty" aria-busy="true">{t('正在查找客户端里的技能和工具…')}</p>}
      {kind === 'hook' && <FormMessage error>{hookRiskWarning()}</FormMessage>}
      {(!loading || catalog) && <>
        {filtered.map(item => <article className="ln-native-resource" key={item.sourceId}>
          <span className="ln-native-type"><Icon name={KIND_ICON[item.kind]} size={18}/></span>
          <div className="ln-native-resource-copy">
            <strong>{item.name}</strong>
            <p>{runtimeLabel(item.runtime)} · {item.sourceScope === 'project' ? t('当前项目') : t('用户配置')}</p>
            <details className="ln-native-source">
              <summary>{t('原文件与导入说明')}</summary>
              <p>{item.sourcePath}</p>
              <p>{importHint(item)}</p>
            </details>
          </div>
          <button
            type="button"
            className="ln-action"
            disabled={busy || loading || !!discoveryError || imported.includes(item.sourceId) || (item.kind === 'hook' && !item.importable) || (item.kind === 'mcp' && !canManageConnections)}
            onClick={() => { void inspect(item) }}>
            {imported.includes(item.sourceId) ? t('已加入') : item.kind === 'hook' && !item.importable ? t('仅限原客户端') : t('检查并导入')}
          </button>
        </article>)}
        {!filtered.length && !discoveryError && !loading && <div className="ln-native-empty">
          <Icon name={KIND_ICON[kind]} size={28}/>
          <strong>{t('没找到这类能力')}</strong>
          <p>{t('换个引擎试试，或检查已连接电脑上的客户端设置')}</p>
        </div>}
        {sources && <details className="ln-native-source ln-source-diagnostics">
          <summary>{t('已检查的来源 · {0} 项', sources.length)}</summary>
          {sources.map((item, index) => <div key={index}>
            <strong>{runtimeLabel(item.runtime)} · {sourceStateLabel(item)}</strong>
            <p>{sourceExplanation(item)}</p>
            {item.path !== '<declared>' && <small>{item.path}</small>}
          </div>)}
        </details>}
        {!!catalog?.errors.length && <details className="ln-native-source">
          <summary>{t('读取时遇到 {0} 个问题', catalog.errors.length)}</summary>
          {catalog.errors.map((row, index) => <p key={index}>{runtimeLabel(row.runtime ?? '')} · {discoveryExplanation(row.code)} <small>{row.code}</small></p>)}
        </details>}
        {catalog?.truncated.limitHit && <FormMessage>{t('文件较多，只显示了部分结果')}</FormMessage>}
      </>}
    </section>}
    <SurfaceDialog open={pendingTab !== null} title={t('放弃未保存的连接？')}
      description={t('切换后会丢失刚填的连接信息')} theme={theme} onClose={() => setPendingTab(null)} className="ln-room-dialog ln-settings-dialog">
      <footer className="ln-form-actions">
        <button type="button" className="ln-action" onClick={() => setPendingTab(null)}>{t('继续编辑')}</button>
        <button type="button" className="ln-action is-danger" onClick={() => { if (pendingTab) switchTab(pendingTab); setPendingTab(null) }}>{t('放弃并切换')}</button>
      </footer>
    </SurfaceDialog>
    <SurfaceDialog
      open={review !== null}
      title={t('确认导入这项能力')}
      description={t('只保存到 LOOM，不修改原文件，也不自动启用')}
      theme={theme}
      onClose={() => { if (!busy) setReview(null) }}
      className="ln-room-dialog ln-settings-dialog">
      <div className="ln-room-content">{review && <>
        {review.item.kind === 'hook' && <FormMessage error>{hookRiskWarning()}</FormMessage>}
        <div className="ln-review-card">
          <h3>{review.item.name}</h3>
          <p>{review.item.sourcePath}</p>
          <p>{t('来源 AI 引擎：{0}', runtimeLabel(review.item.runtime))}</p>
          {review.inspection && <p>{t('技能目录：{0}', review.inspection.sourcePath)}</p>}
          {review.item.kind === 'mcp' && review.item.masked && maskedSummary(review.item.masked) && <p>{t('连接信息（已隐藏密钥）：{0}', maskedSummary(review.item.masked))}</p>}
          {review.item.kind === 'mcp'
            ? <p>{t('密钥留在连接的电脑上。导入后默认停用，不会分配给助手。')}</p>
            : review.preview?.available
              ? <pre>{review.preview.content?.text}</pre>
              : review.preview ? <p>{review.preview.reason?.message || t('这项设置无法直接导入')}</p> : null}
        </div>
        {review.inspection?.candidates.map((candidate, index) => <CapabilityImportCandidate
          key={candidate.name}
          candidate={candidate}
          busy={busy}
          index={index}
          onCommit={name => { void commit(name) }}
        />)}
        {review.inspection?.rejectedCandidates.map((row, index) => <FormMessage error key={index}>{row.message}</FormMessage>)}
        {review.preview?.truncated && <FormMessage error>{t('预览只显示了部分内容，无法导入')}</FormMessage>}
        {error && <FormMessage error>{error}</FormMessage>}
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" disabled={busy} onClick={() => setReview(null)}>{t('取消')}</button>
          {review.item.kind !== 'skill' && <button
            type="button"
            className="ln-action is-primary"
            disabled={busy || (review.item.kind === 'mcp' ? !canManageConnections : !review.preview?.available || review.preview?.truncated === true)}
            onClick={() => { void commit() }}>
            {busy ? t('保存中…') : t('确认导入，暂不启用')}
          </button>}
        </footer>
      </>}</div>
    </SurfaceDialog>
  </>
}

const EMPTY_NODE_LIST: NodeListState = { nodes: null, readError: null, refreshError: null }

/** 撤销确认的只读视图：`expected` 是这次唯一要求输入的确认值——节点有实际显示名就用显示名
 * 原样（保留它原有的空格），显示名为空或全空格时退回真实 nodeId；`usable` 说这个值本身是否
 * 非空。视图只从节点记录推导，不改记录，也不改 nodes-model 的判定。 */
type RevokeConfirmTarget = { expected: string; usable: boolean }

function revokeConfirmTarget(node: ExecutionNodeRecord): RevokeConfirmTarget {
  const label = typeof node.displayName === 'string' ? node.displayName : ''
  const expected = label.trim() ? label : node.nodeId
  return { expected, usable: expected.trim().length > 0 }
}

/** 撤销资格与确认判定。本机 / 不可撤销 / 已作废仍由冻结的 `canConfirmRevoke` 判：用节点自己的
 * 显示名当 typed，让它的名字比较那一支恒成立，剩下的就只是资格结论，不重写也不绕过。
 * 空闲节点照旧直接可确认；在途节点还要求严格匹配 `revokeConfirmTarget` 的 expected——空输入
 * 不再等于空显示名，expected 本身为空时一律不能确认。 */
function canConfirmRevokeWith(node: ExecutionNodeRecord, typed: string): boolean {
  const displayName = typeof node.displayName === 'string' ? node.displayName : ''
  if (!canConfirmRevoke(node, displayName)) return false
  if (node.activeRunCount <= 0) return true
  const target = revokeConfirmTarget(node)
  return target.usable && typed === target.expected
}

function DevicePlatformIcon({ os }: { os: string | null }) {
  const system = os?.toLowerCase()
  if (system === 'macos' || system === 'darwin') return <Icon name="command" size={20}/>
  if (system !== 'windows' && system !== 'linux') return <Icon name="computer" size={20}/>
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
    <rect x="3" y="4" width="18" height="16" rx="2"/>
    <path d={system === 'windows' ? 'M12 4v16M3 12h18' : 'm7 9 3 3-3 3m6 0h4'}/>
  </svg>
}

function DeviceCard({ node, busy, stale, onRevoke }: {
  node: ExecutionNodeRecord; busy: boolean; stale: boolean; onRevoke(): void
}) {
  const t = useUiText()
  const state = statusLabel(node)
  const online = !stale && state.kind === 'ok'
  const screen = deviceScreenCapability(node)
  const name = revokeConfirmTarget(node).expected
  const revokeLabel = node.revokedAt ? t('已撤销') : t('撤销配对')
  const lastKnown = stale ? { ...node, status: 'offline' } : node
  const pairedTime = node.role !== 'local' ? nodeTime(node.pairedAt) : null
  const revokedTime = node.revokedAt ? nodeTime(node.revokedAt) : null
  const now = Date.now()
  const engines = new Set(node.clis.filter(cli =>
    cli.pathPresent && cli.availability !== 'path_missing' && !(online && cli.availability === 'last_seen')
  ).map(cli => cli.adapterKind))
  const engineCount = online ? t('已装 {0} 个 AI 引擎', engines.size) : t('上次检测到 {0} 个 AI 引擎', engines.size)
  return <article className="ln-device-card" data-node-id={node.nodeId} data-node-status={node.status} data-node-role={node.role}>
    <MachineDisclosure name={name} status={stale && !node.revokedAt ? t('尚未确认') : state.text} online={online}
      mark={<span className="ln-device-platform" aria-hidden="true"><DevicePlatformIcon os={node.os}/></span>}
      subtitle={<>{roleLabel(node)}{node.os && ' · ' + node.os}
        {online && <> · <span data-screen-capability={screen}>{screen === 'available' ? t('支持远程屏幕')
          : screen === 'unsupported' ? t('不支持远程屏幕') : t('屏幕能力未上报')}</span></>}
      </>}>
      <div className="ln-device-caps">
        <span>{runSummary(lastKnown)}</span>
        <span>{node.clis.length ? engineCount : t('未检测到 AI 引擎')}</span>
        {node.clis.map(cli => <p className="ln-device-cap-detail" key={cli.adapterKind + ':' + cli.path}>
          {cli.adapterKind} · {cli.version || t('版本未上报')} · {cliPresentation(lastKnown,
            !online && cli.availability !== 'path_missing' ? { ...cli, availability: 'last_seen' } : cli, now).status}
          <small>{cli.path}</small>
        </p>)}
      </div>
      <small className="ln-device-meta">{nodeMeta(lastKnown, now)}
        {pairedTime && <> · {t('配对于')} <time dateTime={pairedTime.dateTime}>{pairedTime.text}</time></>}
        {revokedTime && <> · {t('已撤销')} <time dateTime={revokedTime.dateTime}>{revokedTime.text}</time></>}
      </small>
      <div className="ln-runtime-actions">
        <button type="button" className="ln-action is-danger" disabled={busy || node.role === 'local' || !node.revocable || !!node.revokedAt}
          aria-label={`${revokeLabel} · ${name}`} onClick={onRevoke}>{revokeLabel}</button>
      </div>
    </MachineDisclosure>
  </article>
}

type PairingSession = { ticket: ExecutionNodePairing; deadline: number; known: Set<string> }
const NODE_KITS = { windows: 'Windows', macos: 'macOS', linux: 'Linux' } as const
const NODE_KIT_FILES = { windows: 'loom-node-windows-x64.zip', macos: 'loom-node-macos-arm64.tar.gz', linux: 'loom-node-linux-x64.tar.gz' } as const

function PairValue({ value, label, code, deadline, expired }: {
  value: string; label: string; code?: boolean; deadline: number; expired: boolean
}) {
  const t = useUiText()
  const field = useRef<HTMLElement>(null)
  const [feedback, setFeedback] = useState<'copied' | 'manual' | null>(null)
  useEffect(() => {
    if (feedback !== 'copied') return
    const timeout = setTimeout(() => setFeedback(null), 1600)
    return () => clearTimeout(timeout)
  }, [feedback])
  const copy = async () => {
    if (Date.now() >= deadline) return
    try {
      await navigator.clipboard.writeText(value)
      setFeedback('copied')
    } catch {
      if (field.current) window.getSelection()?.selectAllChildren(field.current)
      setFeedback('manual')
    }
  }
  return <div className="ln-device-value">
    <code ref={field} className={code ? 'is-code' : undefined}>{value}</code>
    <button type="button" className="ln-action" aria-live="polite" disabled={expired} onClick={() => { void copy() }}>
      {feedback === 'copied' ? <><Icon name="check" size={14}/>{t('已复制')}</> : label}
    </button>
    {feedback === 'manual' && !expired && <small role="status">{t('请选中文本手动复制')}</small>}
  </div>
}

function PairingWizard({ session, list, issue, refresh, busy, error, onClose }: {
  session: PairingSession | null; list: NodeListState; issue(): void; refresh(): void
  busy: boolean; error: string; onClose(): void
}) {
  const t = useUiText()
  const [platform, setPlatform] = useState<NodePlatform>('windows')
  const [checking, setChecking] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const deadline = session?.deadline
  const expired = deadline !== undefined && now >= deadline
  const arrivals = session && !list.refreshError ? newOnlineNodes(list.nodes ?? [], session.known) : []
  const found = arrivals.length > 0
  useEffect(() => {
    if (!deadline || expired) return
    const update = () => setNow(Date.now())
    update()
    const timer = setInterval(update, 1000)
    document.addEventListener('visibilitychange', update)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', update) }
  }, [deadline, expired])
  useEffect(() => { if (found) setChecking(true) }, [found])
  const step = !session ? 1 : checking ? 3 : 2
  return <div className="ln-room-content ln-device-steps">
    <div className="ln-device-progress">
      <span>{step} / 3</span>
      <strong>{step === 1 ? t('选择系统') : step === 2 ? t('运行命令') : t('确认上线')}</strong>
      {session && (!checking || !found) && <span className="ln-device-time" data-expired={expired}>
        {pairLifetimeCopy(session.deadline, now)}
      </span>}
    </div>
    {!session ? <>
      <div className="ln-segment-tabs" role="group" aria-label={t('目标电脑系统')}>
        {(Object.keys(NODE_KITS) as NodePlatform[]).map(os => <button type="button" key={os}
          className={platform === os ? 'is-selected' : ''} disabled={busy}
          aria-pressed={platform === os} onClick={() => setPlatform(os)}>{NODE_KITS[os]}</button>)}
      </div>
      <p><a href="https://github.com/zhizhishu/loom-ai/releases" target="_blank" rel="noopener noreferrer">
        {t('下载与 LOOM 版本一致的 {0} 远程连接工具包（{1}）', NODE_KITS[platform], platform === 'windows' ? 'zip' : 'tar.gz')} · {NODE_KIT_FILES[platform]}
      </a><br/>
        {platform === 'windows' ? t('在要连接的电脑上完整解压，再从解压后的文件夹打开 PowerShell') : t('在要连接的电脑上完整解压，再用终端进入解压后的文件夹')}</p>
    </> : !checking && !expired ? <>
      <p>{t('在要连接的电脑上运行命令，按提示粘贴配对码')}</p>
      <div key={session.deadline} className="ln-device-credentials">
        <PairValue value={pairingCommand(session.ticket, platform)} label={t('复制启动命令')} deadline={session.deadline} expired={expired}/>
        <PairValue code value={session.ticket.pairingCode} label={t('复制配对码')} deadline={session.deadline} expired={expired}/>
      </div>
      {session.ticket.reachabilityWarning && <FormMessage>{t('请确认要连接的电脑能访问这个地址')}</FormMessage>}
    </> : <div aria-live="polite">
      {found ? arrivals.map(node => <div className="ln-device-arrival" key={node.nodeId}>
        <strong>{t('新电脑已上线：{0}', node.displayName || node.nodeId)}</strong>
        <small>{nodeMeta(node, now)}</small>
      </div>) : <p>{expired ? t('还没发现新电脑') : t('正在等待电脑上线…')}</p>}
      {list.refreshError && <FormMessage error>{listFailureDetail(list.refreshError)}</FormMessage>}
    </div>}
    {error && <FormMessage error>{error}</FormMessage>}
    <footer className="ln-form-actions">
      {checking && session && <>
        {!expired && <button type="button" className="ln-action" onClick={() => setChecking(false)}>{t('查看配对码')}</button>}
        <button type="button" className="ln-action" disabled={busy} onClick={refresh}><Icon name="refresh" size={14}/>{t('立即刷新')}</button>
      </>}
      {!session || (expired && (!found || !checking))
        ? <button type="button" className="ln-action is-primary" disabled={busy} onClick={() => { setChecking(false); issue() }}>
          {busy ? t('正在获取…') : session ? t('重新生成配对码') : t('下一步：获取配对码')}
        </button>
        : checking
          ? found && <button type="button" className="ln-action is-primary" onClick={onClose}>{t('完成')}</button>
          : <button type="button" className="ln-action is-primary" onClick={() => { setChecking(true); refresh() }}>{t('下一步：查看连接')}</button>}
    </footer>
  </div>
}

export function DeviceSection({ environment, theme }: SettingsMachineProps) {
  const t = useUiText()
  const [sessions, setSessions] = useState(false)
  const hasSessions = pairedDevicesPort(environment) !== null
  return <>
    {hasSessions && <nav className="ln-segment-tabs ln-device-tabs" aria-label={t('被控端')}>
      <button type="button" className={!sessions ? 'is-selected' : ''} onClick={() => setSessions(false)} aria-pressed={!sessions}>{t('远程电脑')}</button>
      <button type="button" id="settings-sessions" className={sessions ? 'is-selected' : ''} onClick={() => setSessions(true)} aria-pressed={sessions}>{t('登录会话')}</button>
    </nav>}
    {sessions && hasSessions
      ? <PairedDevicesSection environment={environment} theme={theme}/>
      : <RemoteComputers key={environment.nodes ? settingsPortKey(environment.nodes) : 'unavailable'} environment={environment} theme={theme}/>}
  </>
}

function RemoteComputers({ environment, theme }: Pick<SettingsMachineProps, 'environment' | 'theme'>) {
  const t = useUiText()
  const nodeApi = environment.nodes
  const [filter, setFilter] = useState<DeviceFilter>('all')
  const [reconciled, setReconciled] = useState(false)
  const [list, setList] = useState<NodeListState>(EMPTY_NODE_LIST)
  const [pairOpen, setPairOpen] = useState(false)
  const [pairing, setPairing] = useState<PairingSession | null>(null)
  const [pairError, setPairError] = useState('')
  const [revoking, setRevoking] = useState<ExecutionNodeRecord | null>(null)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const alive = useRef(true)
  const acting = useRef(false)
  const reading = useRef(false)
  const sequence = useRef(0)
  // A successful revoke is durable. A lagging list may not restore this exact pairing.
  const revokedPairings = useRef(new Map<string, { pairedAt: string; revokedAt: string }>())

  const read = useCallback(async () => {
    const request = ++sequence.current
    reading.current = true
    try {
      const value = await nodeApi.list()
      if (request !== sequence.current || !alive.current) return null
      if (!Array.isArray(value?.nodes) || value.nodes.some(row => !row || typeof row.nodeId !== 'string' || !row.nodeId.trim()
        || typeof row.revocable !== 'boolean' || !Number.isSafeInteger(row.activeRunCount) || row.activeRunCount < 0
        || !Array.isArray(row.clis) || typeof row.displayName !== 'string' || typeof row.pairedAt !== 'string')) {
        setList(current => applyListResult(current, { ok: false, code: 'nodes_unreadable' }))
        return null
      }
      const nodes = value.nodes.map(row => {
        if (row.revokedAt) revokedPairings.current.set(row.nodeId, { pairedAt: row.pairedAt, revokedAt: row.revokedAt })
        const receipt = revokedPairings.current.get(row.nodeId)
        return receipt && receipt.pairedAt === row.pairedAt
          ? { ...row, status: 'offline', revokedAt: receipt.revokedAt, revocable: false } : row
      })
      setList(current => applyListResult(current, { ok: true, nodes }))
      return nodes
    } catch (cause) {
      if (request === sequence.current && alive.current) {
        setList(current => applyListResult(current, { ok: false, code: nodeErrorCode(cause) }))
      }
      return null
    } finally {
      if (request === sequence.current) reading.current = false
    }
  }, [nodeApi])

  useEffect(() => {
    alive.current = true
    void read()
    const refresh = () => {
      if ((typeof document === 'undefined' || !document.hidden) && !acting.current && !reading.current) void read()
    }
    const timer = setInterval(refresh, NODE_LIST_POLL_MS)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refresh)
    return () => {
      alive.current = false
      sequence.current++
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', refresh)
    }
  }, [read])

  const closePairing = () => {
    if (acting.current) return
    setPairOpen(false); setPairError(''); setPairing(null)
  }

  const issue = async () => {
    if (acting.current) return
    acting.current = true
    setBusy(true); setPairError('')
    try {
      // 先拿包含离线电脑的最新名单；刷新失败时不在旧名单上发码。
      const before = await read()
      if (!alive.current) return
      if (!before) {
        setPairError(t('电脑列表刷新失败，请重试'))
        return
      }
      const known = new Set(remoteNodes(before).map(node => node.nodeId))
      const issuedAt = Date.now()
      const ticket = await nodeApi.pair()
      if (!alive.current) return
      const deadline = issuedAt + ticket.expiresInSeconds * 1000
      if (!Number.isSafeInteger(ticket.expiresInSeconds) || !Number.isSafeInteger(deadline) || deadline <= Date.now()
        || !ticket.pairingCode?.trim() || !ticket.connectUrl?.trim()) throw new Error('node_pair_unconfirmed')
      setPairing({ ticket, known, deadline })
    } catch (cause) {
      if (alive.current) setPairError(pairFailure(nodeErrorCode(cause)))
    } finally {
      acting.current = false
      if (alive.current) setBusy(false)
    }
  }

  const revoke = async () => {
    const node = revoking
    if (!node || acting.current || !canConfirmRevokeWith(node, typed)) return
    acting.current = true
    setBusy(true); setError('')
    try {
      // A poll can replace the row while the confirmation is open. Never authorize
      // today's running node with yesterday's idle confirmation.
      const rows = await read()
      const current = currentRevokeTarget(rows, node)
      if (!alive.current) return
      if (!current) {
        if (rows?.some(row => row.nodeId === node.nodeId && row.pairedAt === node.pairedAt && row.revokedAt)) {
          setRevoking(null); setTyped(''); setReconciled(true); return
        }
        setTyped('')
        setError(t('未能确认当前配对，请关闭并刷新电脑列表'))
        return
      }
      if (current.activeRunCount !== node.activeRunCount || current.displayName !== node.displayName
        || !canConfirmRevokeWith(current, typed)) {
        setRevoking(current); setTyped(''); setError(t('电脑信息已变化，请重新确认'))
        return
      }
      const receipt = await nodeApi.revoke(current.nodeId)
      if (!alive.current) return
      if (receipt?.nodeId !== current.nodeId || typeof receipt.revokedAt !== 'string' || !receipt.revokedAt.trim() || receipt.status !== 'offline') {
        throw new Error('node_revocation_unconfirmed')
      }
      revokedPairings.current.set(current.nodeId, { pairedAt: current.pairedAt, revokedAt: receipt.revokedAt })
      setRevoking(null); setTyped('')
      setList(previous => ({ ...previous, nodes: previous.nodes?.map(row => row.nodeId === current.nodeId && row.pairedAt === current.pairedAt
        ? { ...row, status: 'offline', revokedAt: receipt.revokedAt, revocable: false } : row) ?? null }))
      await read()
    } catch (cause) {
      // Even an error can follow a durable revocation. Reconcile without replaying it.
      if (!alive.current) return
      const rows = await read()
      if (!alive.current) return
      const revoked = rows?.some(row => row.nodeId === node.nodeId && row.pairedAt === node.pairedAt && row.revokedAt)
      if (revoked) { setRevoking(null); setTyped(''); setReconciled(true) }
      else {
        const code = nodeErrorCode(cause)
        setTyped('')
        setError(rows && (code === 'node_not_found' || code === 'node_not_revocable')
          ? revokeFailure(code) : t('撤销结果尚未确认，请重新读取'))
      }
    } finally {
      acting.current = false
      if (alive.current) setBusy(false)
    }
  }

  const revokeTarget = revoking ? revokeConfirmTarget(revoking) : null
  const shown = list.nodes?.filter(node => deviceMatchesFilter(node, filter))
  const empty = filter === 'all' && list.nodes !== null && !remoteNodes(list.nodes).some(node => !node.revokedAt)
  const connect = <button type="button" id="settings-pair" className="ln-action is-primary" disabled={busy} onClick={() => setPairOpen(true)}>
    <Icon name="plus" size={15}/>{t('连接新电脑')}
  </button>
  return <>
    <section id="settings-computers" className="ln-device-list" aria-label={t('远程电脑')}>
      <div className="ln-device-tools">
        {list.nodes && <nav className="ln-segment-tabs" aria-label={t('筛选电脑')}>
          {([['all', t('全部')], ['online', t('在线')], ['offline', t('离线')], ['revoked', t('已撤销')]] as const).map(([key, label]) =>
            <button type="button" key={key} className={filter === key ? 'is-selected' : ''} aria-pressed={filter === key}
              onClick={() => setFilter(key)}>{label}</button>)}
        </nav>}
        {list.nodes && <button type="button" className="ln-action" disabled={busy} onClick={() => { if (!reading.current) void read() }}><Icon name="refresh" size={14}/>{t('刷新')}</button>}
        {!empty && connect}
      </div>
      {reconciled && <FormMessage>{t('已确认配对撤销，其他清理结果尚未确认')}</FormMessage>}
      {list.refreshError && <FormMessage error>{t('刷新失败，暂时显示上次的电脑列表')}</FormMessage>}
      {list.readError
        ? <div className="ln-settings-rows ln-settings-inset ln-device-card ln-device-empty" role="alert">
          <strong>{listFailureDetail(list.readError)}</strong>
          <button type="button" className="ln-action" onClick={() => { void read() }}>{t('重新读取')}</button>
        </div>
        : list.nodes === null && <p role="status">{t('正在读取电脑列表…')}</p>}
      {!!shown?.length && <div className="ln-settings-rows ln-settings-inset ln-device-rows">
        {shown.map(node => <DeviceCard key={JSON.stringify([node.nodeId, node.pairedAt])} node={node} stale={Boolean(list.refreshError)} busy={busy || Boolean(list.refreshError)}
          onRevoke={() => { setReconciled(false); setError(''); setTyped(''); setRevoking(node) }}/>)}
      </div>}
      {filter !== 'all' && shown?.length === 0 && <p role="status">{t('没有符合条件的电脑')}</p>}
      {empty && <div className="ln-settings-rows ln-settings-inset ln-device-card ln-device-empty">
        <Icon name="computer" size={26}/>
        <strong>{t('还没有连接远程电脑')}</strong>
        {connect}
      </div>}
    </section>
    <SurfaceDialog open={pairOpen} title={t('连接新电脑')} theme={theme} className="ln-room-dialog ln-settings-dialog ln-device-dialog" onClose={closePairing}>
      {pairOpen && <PairingWizard session={pairing} list={list} busy={busy} error={pairError}
        issue={() => { void issue() }} refresh={() => { void read() }} onClose={closePairing}/>}
    </SurfaceDialog>
    <SurfaceDialog
      open={revoking !== null}
      title={t('撤销这台电脑的配对？')}
      description={revoking && revoking.activeRunCount > 0
        ? t('这台电脑还有任务在运行。输入下方名称确认撤销，已有文件会保留。')
        : t('撤销后，这台电脑不再接收任务，已有文件会保留')}
      theme={theme}
      className="ln-room-dialog ln-settings-dialog"
      onClose={() => { if (!busy) { setRevoking(null); setTyped('') } }}>
      <div className="ln-room-content">{revoking && <>
        <div className="ln-review-card">
          <h3>{revokeTarget?.expected ?? revoking.nodeId}</h3>
          <p>{roleLabel(revoking)} · {statusLabel(revoking).text} · {runSummary(revoking)}</p>
          <details className="ln-cap-detail" style={{ marginLeft: 0 }}><summary>{t('诊断详情')}</summary><small>{nodeMeta(revoking, Date.now())}</small></details>
        </div>
        {revoking.activeRunCount > 0 && <label className="ln-field">
          <span>{t('输入 {0} 以确认', revokeTarget?.expected ?? '')}</span>
          <input
            value={typed}
            onChange={event => setTyped(event.target.value)}
            disabled={busy}
            placeholder={revokeTarget?.expected}
            autoComplete="off"
            spellCheck={false}
            aria-label={t('输入设备名以确认撤销')}/>
        </label>}
        {error && <FormMessage error>{error}</FormMessage>}
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" disabled={busy} onClick={() => { setRevoking(null); setTyped('') }}>{t('取消')}</button>
          <button type="button" className="ln-action is-danger" disabled={busy || !canConfirmRevokeWith(revoking, typed)} onClick={() => { void revoke() }}>{busy ? t('正在撤销…') : t('撤销配对')}</button>
        </footer>
      </>}</div>
    </SurfaceDialog>
  </>
}
