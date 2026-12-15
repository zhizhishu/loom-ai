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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ExecutionNodePairing, ExecutionNodeRecord, HostPlatformKey, SkillImportCandidate, SkillImportInspection, WorkspaceSelection } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { uiAttribute, useUiText } from '../interface-language'
import { NODE_LIST_POLL_MS, nodeErrorCode } from '../nodes-api'
import {
  applyListResult,
  canConfirmRevoke,
  cliPresentation,
  listFailureDetail,
  newOnlineNodes,
  nodeMeta,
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
import { Icon, IconButton } from './icons'
import { createCapabilityPort } from './capability-service'
import { hostFeatureError, type NativeCapability, type NativeCatalog, type NativeKind, type NativePreview } from './host-services'
import { McpConnections } from './McpConnections'
import { PluginMarketplace } from './PluginMarketplace'
import { discoveryExplanation, hookRiskWarning, sourceExplanation, sourceStateLabel } from './native-source-presentation'
import { PairedDevicesSection, pairedDevicesPort } from './PairedDevicesSection'
import { readMcpConnections } from './mcp-service'
import { RuntimeConnectionSettings } from './RuntimeConnectionSettings'
import {
  createRuntimeSetupPort,
  type ProductRuntimeKind,
  type RuntimeProgramCard,
  type RuntimeSetupRead,
  type RuntimeSetupState
} from './runtime-setup-service'
import { WorkspaceManager } from './WorkspaceManager'
import './plan-a-devices.css'

/** 四个 CLI 对应四种 Core 引擎；内置和外部 Pi 共用一个连接。
 * installable 只表示提供接入指引，是否可用仍以部署选择和平台策略为准。 */
export const RUNTIMES = [
  { value: 'claude-code-cli', label: 'Claude Code', mark: 'C', installable: true },
  { value: 'codex-cli', label: 'Codex', mark: '▧', installable: true },
  { value: 'deepseek-harness', label: 'DSH', mark: 'D', installable: true },
  { value: 'pi', label: 'Pi', mark: 'π', installable: true }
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
      ? t('想用外部 Pi？按官方指南安装 1.8.0 或更新版本，再到连接设置里选择程序路径。')
      : runtimeKind === 'deepseek-harness'
        ? t('按官方指南安装 DSH，完成后点「重新发现」。')
        : t('按官方指南安装。LOOM 不代为下载，也不内置该引擎；完成后点「重新发现」。')}</p>
    {guide && <a className="ln-runtime-install-guide-link" href={guide.docs} target="_blank" rel="noopener noreferrer">{t('打开官方安装指南')}<span aria-hidden="true">↗</span></a>}
    {guide?.command && <div className="ln-runtime-install-command"><span aria-hidden="true">$</span><code>{guide.command}</code></div>}
  </div>
}

export type SettingsMachineProps = {
  environment: BusinessEnvironment
  theme: 'day' | 'night'
  threadId?: string
  /** 重新读取主机侧变化（能力、运行端）并刷新会话。 */
  onChanged(): void
}

/** 工作目录：直接把既有工作区管理面板内嵌进分区，不再套一层对话框。 */
export function WorkspaceDirectorySection({ environment, theme, onStart }: {
  environment: BusinessEnvironment; theme: 'day' | 'night'; onStart(value: WorkspaceSelection): void
}) {
  return <div className="ln-settings-block">
    <WorkspaceManager embedded environment={environment} theme={theme} onStart={onStart} onClose={() => undefined}/>
  </div>
}

/** 运行端：四个引擎卡片 + 发现/检查 + 单个引擎的连接设置。
 * 两个读取源分开结算：运行端状态与原生能力清单任一失败都不清空另一个已读到的数据。 */
export function RuntimeSection({ environment, theme, threadId, onChanged, onConnections, onManageAssistants }: SettingsMachineProps & {
  onConnections(runtime?: ProductRuntimeKind): void; onManageAssistants(): void
}) {
  const t = useUiText()
  const runtimePort = useMemo(() => createRuntimeSetupPort(environment.client), [environment.client])
  // 只读一次可选 Host 端口，避免在闭包里反复走可选链而被当成可空。
  const workbench = environment.workbench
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
      workbench
        ? workbench.catalog(threadId)
        : Promise.reject(new Error(uiAttribute('这台电脑暂时无法列出客户端里的工具和技能。')))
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
      setCatalogError(hostFeatureError(catalogRead.reason))
    }
    setLoading(false)
  }, [runtimePort, workbench, threadId])

  useEffect(() => {
    void load()
    return () => { generation.current++ }
  }, [load])

  const pending = runtime?.status === 'ready' && runtime.cards.some(card => card.setupState === 'check_pending')
  useEffect(() => {
    if (!pending) return
    let ended = false
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void runtimePort.read().then(value => { if (!ended) setRuntime(value) }).catch(() => undefined)
    }, 1800)
    return () => { ended = true; clearInterval(timer) }
  }, [pending, runtimePort])

  const runCheck = async () => {
    const current = pendingCheck
    if (!current || acting.current) return
    acting.current = true
    setBusy(true); setError(''); setNotice('')
    try {
      const result = current === 'rescan' ? await runtimePort.rescan() : await runtimePort.probe(current)
      if (result.status === 'rejected') throw new Error(result.message)
      setPendingCheck(null)
      setNotice(current === 'rescan'
        ? t('已请这台电脑重新查找引擎。')
        : t('检查结束。你的助手和模型没有改变。'))
      await load()
    } catch (cause) {
      // 失败留在对话框里，用户可以直接重试或取消，不丢这次动作的身份。
      setError(hostFeatureError(cause))
    } finally {
      acting.current = false
      setBusy(false)
    }
  }

  const cards = runtime?.status === 'ready' ? runtime.cards : []
  const platform = runtime?.status === 'ready' ? runtime.platform : null
  const entries = visibleRuntimeEntries(runtime)
  const pi = cards.find(row => row.runtimeKind === 'pi')
  const piDetail = pi?.check.failure?.summary || pi?.discovery.diagnosticCode
  const piBlocked = pi?.setupState === 'platform_unsupported' || pi?.setupState === 'policy_disabled'
  const piFound = pi?.discovery.status === 'found' || catalog?.programs.some(row => row.kind === 'pi' && row.detected) === true
  return <>
    {entries.some(entry => entry.value === 'pi') && <section className="ln-settings-block" data-testid="runtime-builtin" aria-label={t('内置引擎')}>
      <div className="ln-panel-title"><div><h3>{t('内置引擎')}</h3><small>{t('LOOM 自带 Pi · 开箱即用')}</small></div></div>
      <div className="ln-runtime-card-top">
        <span className="ln-runtime-mark is-pi">π</span>
        <div><h3>{t('当前 Pi')}</h3><span className="ln-runtime-state">{runtimeNeedsInstall(pi) ? t('暂时找不到程序路径') : runtimeStateLabel(pi, piFound, loading)}</span></div>
        {pi?.setupState === 'verified' && <Icon name="check" size={17}/>}
      </div>
      <p className="ln-native-help">{t('用自带的 Pi 不用另装程序。接入外部 Pi 后，这里显示的是你选用的那一个。')}</p>
      <details className="ln-native-source">
        <summary>{t('版本、模型与程序路径')}</summary>
        <p>{t('版本')} · {pi?.reportedVersion ?? t('尚未核验')} · {t('模型')} · {pi?.modelCatalog.modelCount ?? '—'}</p>
        <p>{pi?.discovery.executablePath || t('暂时找不到程序路径')}</p>
        {piDetail && <p>{piDetail}</p>}
      </details>
      {!piBlocked && <div className="ln-runtime-actions">
        <button type="button" className="ln-action" disabled={busy} aria-label={t('{0} 连接设置', 'Pi')} onClick={() => setConnectionRuntime('pi')}>{t('连接设置')}</button>
        <button type="button" className="ln-action" data-testid="runtime-check-pi" disabled={busy || !piFound} onClick={() => { setError(''); setPendingCheck('pi') }}>{t('检查当前 Pi')}</button>
      </div>}
    </section>}
    <section className="ln-settings-block" data-testid="runtime-external" aria-label={t('外置 CLI 引擎')}>
    <div className="ln-panel-title">
      <div><h3>{t('外置 CLI 引擎')}</h3><small>{t('Claude Code、Codex、DSH 和外部 Pi 都可选。查找程序时只读，不改本机配置。')}</small></div>
      <button type="button" className="ln-action" disabled={busy || loading} onClick={() => { setError(''); setPendingCheck('rescan') }}><Icon name="refresh" size={14}/>{t('重新发现')}</button>
    </div>
    {runtime?.status === 'error' && <FormMessage error>{runtime.message}</FormMessage>}
    {error && pendingCheck === null && <FormMessage error>{error}</FormMessage>}
    {notice && <FormMessage>{notice}</FormMessage>}
    {catalogError && <FormMessage error>{catalog
      ? t('暂时读不到客户端配置，先显示上次的结果：{0}', catalogError)
      : t('暂时读不到客户端配置：{0}', catalogError)}</FormMessage>}
    <div className="ln-runtime-cards">{entries.map(entry => {
      if (entry.value === 'pi') return <article className="ln-runtime-card" key="pi" data-runtime="pi">
        <div className="ln-runtime-card-top">
          <span className="ln-runtime-mark is-pi">π</span>
          <div><h3>{t('外部 Pi')}</h3><span className="ln-runtime-state">{piBlocked ? runtimeStateLabel(pi, piFound, loading) : t('可选')}</span></div>
        </div>
        {!piBlocked && <>
          <p>{t('已有自己的 Pi？在「连接设置 › 高级选项」里选择程序路径。内置和外部 Pi 共用一套设置。')}</p>
          <details className="ln-native-source">
            <summary>{t('外部 Pi 安装指南')}</summary>
            <RuntimeInstallHint runtimeKind="pi" platform={platform}/>
          </details>
          <div className="ln-runtime-actions">
            <button type="button" className="ln-action" disabled={busy} onClick={() => setConnectionRuntime('pi')}>{t('选择外部 Pi')}</button>
            <button type="button" className="ln-action" onClick={() => onConnections('pi')}>{t('查看能力')}</button>
          </div>
        </>}
      </article>
      const card = cards.find(row => row.runtimeKind === entry.value)
      const program = catalog?.programs.find(row => row.kind === entry.value)
      const detected = card?.discovery.status === 'found' || program?.detected === true
      const ready = card?.setupState === 'verified'
      const resources = catalog ? catalog.items.filter(row => row.runtime === entry.value).length : null
      // 准入一层：平台不支持与被产品策略禁用的引擎没有任何检查或安装入口。
      const blocked = card?.setupState === 'platform_unsupported' || card?.setupState === 'policy_disabled'
      // 动作不依赖运行端状态是否读到：读失败（或这台引擎这次没有卡片）时，连接设置、查看能力仍是
      // 真实入口，检查按钮照旧按「主机是否发现程序」自己 disabled，不伪造任何状态。
      const actions = entry.installable && !blocked
      return <article className={`ln-runtime-card${ready ? ' is-ready' : ''}`} key={entry.value} data-runtime={entry.value} data-runtime-state={card?.setupState ?? 'unread'}>
        <div className="ln-runtime-card-top">
          <span className={`ln-runtime-mark is-${entry.value}`}>{entry.mark}</span>
          <div><h3>{entry.label}</h3><span className="ln-runtime-state">{runtimeStateLabel(card, detected, loading)}</span></div>
          {ready && <Icon name="check" size={17}/>}
        </div>
        <p>{t('使用电脑上已有的 {0}，保留原来的设置。', entry.label)}</p>
        {runtimeNeedsInstall(card) && entry.installable && <RuntimeInstallHint runtimeKind={entry.value} platform={platform}/>}
        <div className="ln-runtime-facts">
          <span>{t('版本')} <b>{card?.reportedVersion ?? t('尚未核验')}</b></span>
          <span>{t('模型')} <b>{card ? card.modelCatalog.modelCount : '—'}</b></span>
          <span>{t('能力')} <b>{resources ?? '—'}</b></span>
        </div>
        <details className="ln-native-source">
          <summary>{t('安装与检查详情')}</summary>
          <p>{card?.discovery.executablePath || program?.executablePath || t('暂时找不到程序路径')}</p>
          <p>{card?.check.failure?.summary || card?.discovery.diagnosticCode || (actions && detected && t('点「检查可用性」确认登录和模型状态。'))}</p>
        </details>
        {actions && <div className="ln-runtime-actions" style={{flexWrap:'wrap'}}>
          <button type="button" className="ln-action" data-testid={`runtime-check-${entry.value}`} disabled={busy || !detected} title={detected ? undefined : t('还没找到这个程序。装好后点「重新发现」。')} onClick={() => { setError(''); setPendingCheck(entry.value) }}>{t('检查可用性')}</button>
          <button type="button" className="ln-action" aria-label={t('{0} 连接设置', entry.label)} disabled={busy} onClick={() => setConnectionRuntime(entry.value)}>{t('连接设置')}</button>
          <button type="button" className="ln-action" onClick={() => onConnections(entry.value)}>{t('查看能力')}</button>
        </div>}
      </article>
    })}</div>
    <div className="ln-native-next">
      <div><strong>{t('给助手选择 AI 引擎和模型')}</strong><p>{t('每位助手都可以单独选择引擎和模型。')}</p></div>
      <button type="button" className="ln-action is-primary" onClick={onManageAssistants}>{t('管理助手')}</button>
    </div>
    </section>
    <SurfaceDialog
      open={pendingCheck !== null}
      title={pendingCheck === 'rescan' ? t('重新发现 AI 引擎？') : t('检查这个引擎？')}
      description={t('检查会在连接的电脑上进行，不会发送任务或更换模型。')}
      theme={theme}
      onClose={() => { if (!busy) setPendingCheck(null) }}
      className="ln-room-dialog">
      <div className="ln-room-content">
        <p className="ln-native-help">{pendingCheck === 'rescan'
          ? t('查找程序时可能会读取终端环境变量，不会改动客户端配置。')
          : t('这会启动当前程序，可能用到已登录的账号，也可能加载扩展或执行已有的 Hook 命令。')}</p>
        {error && <FormMessage error>{error}</FormMessage>}
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" disabled={busy} onClick={() => setPendingCheck(null)}>{t('取消')}</button>
          <button type="button" className="ln-action is-primary" data-testid="runtime-check-start" disabled={busy} onClick={() => { void runCheck() }}>{busy ? t('正在检查…') : t('开始检查')}</button>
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

type PluginTab = 'market' | 'mcp' | 'import'

/** 连接：客户端已声明的能力目录（技能/MCP/规则/Hook）加 MCP 连接本身。
 * 导入是三个显式步骤——检查原来源与摘要、用户确认、才写入；任何一步失败都不落盘。 */
export function ConnectionsSection({ environment, theme, threadId, onChanged, onDirtyChange, initialRuntime }: SettingsMachineProps & {
  onDirtyChange(dirty: boolean): void
  /** 「运行端」的「查看能力」带进来的引擎，作为初始筛选。 */
  initialRuntime?: ProductRuntimeKind | null
}) {
  const t = useUiText()
  const client = environment.client
  const workbench = environment.workbench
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
  const [tab, setTab] = useState<PluginTab>(initialRuntime ? 'import' : 'market')
  const [pendingTab, setPendingTab] = useState<PluginTab | null>(null)
  const [mcpDirty, setMcpDirty] = useState(false)
  const generation = useRef(0)
  const mutationEpoch = useRef(0)
  // 同步互斥位：一次只允许一条检查或导入在飞，重复点按不会发第二次请求。
  const acting = useRef(false)
  // 已经提交成功的技能身份：写失败后重试复用，不换新 id 再创建一次。
  const registered = useRef(new Map<string, string>())

  useEffect(() => { setRuntimeFilter(initialRuntime ?? 'all') }, [initialRuntime])
  const openTab = (next: PluginTab) => {
    if (tab === next || busy) return
    if (mcpDirty) setPendingTab(next)
    else setTab(next)
  }
  useEffect(() => { onDirtyChange(mcpDirty) }, [mcpDirty, onDirtyChange])
  useEffect(() => () => { onDirtyChange(false) }, [onDirtyChange])

  const load = useCallback(async () => {
    const ticket = ++generation.current
    setLoading(true); setDiscoveryError('')
    try {
      if (!workbench) throw new Error(uiAttribute('这台电脑暂时无法列出客户端里的工具和技能。'))
      const resources = await workbench.catalog(threadId)
      if (ticket !== generation.current) return
      setCatalog(resources)
    } catch (cause) {
      // 读失败不画成空名单：保留上一次读到的清单，只报这一次的失败。
      if (ticket === generation.current) setDiscoveryError(hostFeatureError(cause))
    } finally {
      if (ticket === generation.current) setLoading(false)
    }
  }, [workbench, threadId])

  useEffect(() => {
    if (tab !== 'import') return
    void load()
    return () => { generation.current++; mutationEpoch.current++ }
  }, [load, tab])

  const inspect = async (item: NativeCapability) => {
    if (acting.current || !workbench || imported.includes(item.sourceId)) return
    const ticket = mutationEpoch.current
    acting.current = true
    setBusy(true); setError(''); setNotice('')
    try {
      let next: ImportReview = { item, id: importRequestId() }
      if (item.kind === 'skill') {
        const folder = skillFolder(item.sourcePath)
        if (!folder) throw new Error(t('找不到这个技能的文件夹。'))
        const inspection = await capabilityPort.inspectSkill(folder)
        if (!sameSource(inspection.sourcePath, folder)) throw new Error(t('技能目录变了，请刷新后再试。'))
        if (!inspection.candidates.length) {
          throw new Error(inspection.rejectedCandidates[0]?.message || t('没有找到能导入的技能。'))
        }
        next = { ...next, inspection }
      } else if (item.kind === 'mcp') {
        const config = await readMcpConnections(client)
        if (config.status !== 'ready') throw new Error(config.message)
        next = { ...next, configDigest: config.configDigest }
      } else {
        const preview = await workbench.preview(item.sourceId, item.digest, threadId)
        // 预览必须对应这条来源与这个摘要；对不上宁可拒绝，也不保存别处的正文。
        if (preview.sourceId !== item.sourceId || preview.digest !== item.digest) throw new Error(t('预览和原文件不一致，请刷新后再试。'))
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
    if (!frozen || !workbench || acting.current || imported.includes(frozen.item.sourceId)) return
    const ticket = mutationEpoch.current
    acting.current = true
    setBusy(true); setError(''); setNotice('')
    try {
      if (frozen.item.kind === 'skill') {
        if (!frozen.inspection) throw new Error(t('缺少检查结果，请重新检查。'))
        const candidate = frozen.inspection.candidates.find(row => row.name === candidateName)
        if (!candidate) throw new Error(t('列表里找不到这个技能，请重新检查。'))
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
          if (result.status !== 'applied') throw new Error(result.message || t('还不能确认导入是否成功，请刷新列表查看。'))
          if (!result.skillId) throw new Error(t('导入后没拿到技能编号。请先刷新能力库，别重复导入。'))
          skillId = result.skillId
          registered.current.set(key, skillId)
        }
        await capabilityPort.registerSkill(skillId)
      } else if (frozen.item.kind === 'mcp') {
        if (!frozen.configDigest) throw new Error(t('还没读到连接设置，请重新检查。'))
        const result = await workbench.importMcp(frozen.item.sourceId, frozen.item.digest, frozen.configDigest, threadId)
        if (result.status === 'conflict') throw new Error(t('原文件或连接设置变了，请重新检查后再导入。'))
        if (result.status !== 'ok' || !result.serverId || result.enabled !== false || result.assignedAgentIds?.length) {
          throw new Error(t('请刷新列表，确认连接已停用，也没分配给助手。'))
        }
      } else {
        const preview = frozen.preview
        if (!preview?.available || preview.truncated || !preview.content?.text) throw new Error(t('内容不完整，无法导入。'))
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
        ? t('连接已保存，默认停用。到「已连接 MCP」启用后，再为助手勾选。')
        : t('已加入能力库。到「管理助手 › 能力」勾选后才能使用。'))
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
    if (item.kind === 'mcp') return t('导入后连接默认停用。请先在「已连接 MCP」启用，再分配给助手。')
    if (item.kind !== 'hook') return t('导入不会自动启用。请到助手的能力页勾选。')
    if (item.importable) return t('导入不会运行命令。启用前请核对命令和生效范围。')
    return item.import?.reason === 'native_hook_contains_sensitive_fields'
      ? t('命令可能含有敏感信息，只能在原客户端使用。')
      : t('这种 Hook 暂时只能在原客户端使用。')
  }

  return <>
    <nav className="ln-segment-tabs" aria-label={t('插件与扩展')}>
      {(['market', 'mcp', 'import'] as const).map(value => <button type="button" key={value}
        data-testid={`plugins-${value}`} className={tab === value ? 'is-selected' : ''} aria-pressed={tab === value}
        disabled={busy} onClick={() => openTab(value)}>
        {value === 'market' ? t('发现市场') : value === 'mcp' ? t('已连接 MCP') : t('从本机导入')}
      </button>)}
    </nav>
    {tab === 'market' && <PluginMarketplace client={client} theme={theme} onChanged={onChanged} onOpenMcpTab={() => openTab('mcp')}/>}
    {tab === 'mcp' && <section className="ln-settings-block" aria-label={t('已连接 MCP')}>
      <McpConnections client={client} theme={theme} onChanged={onChanged} onDirty={setMcpDirty}/>
    </section>}
    {tab === 'import' && <section className="ln-settings-block" aria-label={t('从本机导入')}>
      <div className="ln-panel-title">
        <div><h3>{t('从客户端选择')}</h3><small>{t('只读查看连接电脑上的客户端配置。确认导入后，只保存到 LOOM，不改原文件。')}</small></div>
        <IconButton icon="refresh" label={t('刷新客户端列表')} disabled={busy || loading} onClick={() => { void load() }}/>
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
      {discoveryError && <FormMessage error>{catalog
        ? t('暂时读不到客户端配置，先显示上次的结果：{0}', discoveryError)
        : t('暂时读不到客户端配置：{0}', discoveryError)}</FormMessage>}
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
            disabled={busy || imported.includes(item.sourceId) || (item.kind === 'hook' && !item.importable)}
            onClick={() => { void inspect(item) }}>
            {imported.includes(item.sourceId) ? t('已加入') : item.kind === 'hook' && !item.importable ? t('仅限原客户端') : t('检查并导入')}
          </button>
        </article>)}
        {!filtered.length && !discoveryError && !loading && <div className="ln-native-empty">
          <Icon name={KIND_ICON[kind]} size={28}/>
          <strong>{t('没有发现这一类能力')}</strong>
          <p>{t('试试切换引擎，或到连接的电脑上检查客户端配置。')}</p>
        </div>}
        {sources && <details className="ln-native-source ln-source-diagnostics">
          <summary>{t('扫描了哪些来源 · {0} 项', sources.length)}</summary>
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
        {catalog?.truncated.limitHit && <FormMessage>{t('文件较多，这次只显示部分结果。')}</FormMessage>}
      </>}
    </section>}
    <SurfaceDialog open={pendingTab !== null} title={t('放弃未保存的连接？')}
      description={t('切换后，刚填写的连接信息会丢失。')} theme={theme} onClose={() => setPendingTab(null)} className="ln-room-dialog">
      <footer className="ln-form-actions">
        <button type="button" className="ln-action" onClick={() => setPendingTab(null)}>{t('继续编辑')}</button>
        <button type="button" className="ln-action" onClick={() => { if (pendingTab) setTab(pendingTab); setPendingTab(null) }}>{t('放弃并切换')}</button>
      </footer>
    </SurfaceDialog>
    <SurfaceDialog
      open={review !== null}
      title={t('确认导入这项能力')}
      description={t('只保存到 LOOM。原文件不会变，也不会自动启用。')}
      theme={theme}
      onClose={() => { if (!busy) setReview(null) }}
      className="ln-room-dialog">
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
              : review.preview ? <p>{review.preview.reason?.message || t('这项配置无法直接导入。')}</p> : null}
        </div>
        {review.inspection?.candidates.map((candidate, index) => <CapabilityImportCandidate
          key={candidate.name}
          candidate={candidate}
          busy={busy}
          index={index}
          onCommit={name => { void commit(name) }}
        />)}
        {review.inspection?.rejectedCandidates.map((row, index) => <FormMessage error key={index}>{row.message}</FormMessage>)}
        {review.preview?.truncated && <FormMessage error>{t('正文超过预览范围，不能导入不完整内容。')}</FormMessage>}
        {error && <FormMessage error>{error}</FormMessage>}
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" disabled={busy} onClick={() => setReview(null)}>{t('取消')}</button>
          {review.item.kind !== 'skill' && <button
            type="button"
            className="ln-action is-primary"
            disabled={busy || (review.item.kind !== 'mcp' && (!review.preview?.available || review.preview?.truncated === true))}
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

function DeviceCard({ node, busy, onRevoke }: { node: ExecutionNodeRecord; busy: boolean; onRevoke(): void }) {
  const t = useUiText()
  const state = statusLabel(node)
  const online = state.kind === 'ok'
  const now = Date.now()
  const engines = new Set(node.clis.filter(cli =>
    cli.pathPresent && cli.availability !== 'path_missing' && !(online && cli.availability === 'last_seen')
  ).map(cli => cli.adapterKind))
  const engineCount = online ? t('已装 {0} 个 AI 引擎', engines.size) : t('上次检测到 {0} 个 AI 引擎', engines.size)
  return <article className="ln-device-card" data-node-id={node.nodeId} data-node-status={node.status} data-node-role={node.role}>
    <header>
      <span className="ln-device-platform" title={node.os ?? undefined}>
        <DevicePlatformIcon os={node.os}/>
        <span className="ln-device-dot" data-online={online}/>
      </span>
      <div className="ln-device-name">
        <strong>{node.displayName || node.nodeId}</strong>
        <small><span>{roleLabel(node)}</span>{node.os && ' · ' + node.os}</small>
      </div>
      <button type="button" className="ln-action"
        disabled={busy || node.role === 'local' || !node.revocable || !!node.revokedAt}
        onClick={onRevoke}>{node.revokedAt ? t('已撤销') : t('撤销配对')}</button>
    </header>
    <div className="ln-device-caps">
      <span data-online={online}>{state.text}</span>
      <span>{runSummary(node)}</span>
      {node.clis.length ? <details>
        <summary>{engineCount}</summary>
        {node.clis.map(cli => <p key={cli.adapterKind + ':' + cli.path}>
          {cli.adapterKind} · {cli.version || t('版本未上报')} · {cliPresentation(node, cli, now).status}
          <small>{cli.path}</small>
        </p>)}
      </details> : <span>{t('未检测到 AI 引擎')}</span>}
      <span>{node.computer?.advertised ? t('支持远程屏幕') : t('仅任务执行')}</span>
    </div>
    <details className="ln-device-meta"><summary>{t('连接详情')}</summary><small>{nodeMeta(node, now)}</small></details>
  </article>
}

type PairingSession = { ticket: ExecutionNodePairing; deadline: number; known: Set<string> }
const NODE_KITS = { windows: 'Windows', macos: 'macOS', linux: 'Linux' } as const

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
    {feedback === 'manual' && !expired && <small role="status">{t('请选中文本手动复制。')}</small>}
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
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [deadline, expired])
  useEffect(() => { if (found) setChecking(true) }, [found])
  const step = !session ? 1 : checking ? 3 : 2
  return <div className="ln-room-content ln-device-steps">
    <div className="ln-device-progress">
      <span>{step} / 3</span>
      <strong>{step === 1 ? t('选择目标系统') : step === 2 ? t('复制命令与配对码') : t('检测电脑上线')}</strong>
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
      <p>{t('下载与 LOOM 同版本的 {0} 独立 Node kit（{1}）。', NODE_KITS[platform], platform === 'windows' ? 'zip' : 'tar.gz')}<br/>
        {platform === 'windows' ? t('在目标电脑解压整个包，在解压目录打开 PowerShell。') : t('在目标电脑解压整个包，在终端进入解压目录。')}</p>
    </> : !checking ? <>
      <p>{t('在目标电脑运行命令，按提示粘贴配对码。')}</p>
      <div key={session.deadline} className="ln-device-credentials">
        <PairValue value={pairingCommand(session.ticket, platform)} label={t('复制启动命令')} deadline={session.deadline} expired={expired}/>
        <PairValue code value={session.ticket.pairingCode} label={t('复制配对码')} deadline={session.deadline} expired={expired}/>
      </div>
      {session.ticket.reachabilityWarning && <FormMessage>{t('请确认目标电脑能访问这个服务地址。')}</FormMessage>}
    </> : <div aria-live="polite">
      {found ? arrivals.map(node => <div className="ln-device-arrival" key={node.nodeId}>
        <strong>{t('发现新上线电脑：{0}', node.displayName || node.nodeId)}</strong>
        <small>{nodeMeta(node, now)}</small>
      </div>) : <p>{expired ? t('还没有发现新电脑。') : t('等待目标电脑上线…')}</p>}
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
          : <button type="button" className="ln-action is-primary" onClick={() => { setChecking(true); refresh() }}>{t('下一步：检测上线')}</button>}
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
      <button type="button" className={sessions ? 'is-selected' : ''} onClick={() => setSessions(true)} aria-pressed={sessions}>{t('登录会话')}</button>
    </nav>}
    {sessions && hasSessions
      ? <PairedDevicesSection environment={environment} theme={theme}/>
      : <RemoteComputers environment={environment} theme={theme}/>}
  </>
}

function RemoteComputers({ environment, theme }: Pick<SettingsMachineProps, 'environment' | 'theme'>) {
  const t = useUiText()
  const nodeApi = environment.nodes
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

  const read = useCallback(async () => {
    const request = ++sequence.current
    reading.current = true
    try {
      const value = await nodeApi.list()
      if (request !== sequence.current || !alive.current) return null
      if (!Array.isArray(value?.nodes)) {
        setList(current => applyListResult(current, { ok: false, code: 'nodes_unreadable' }))
        return null
      }
      setList(current => applyListResult(current, { ok: true, nodes: value.nodes }))
      return value.nodes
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
        setPairError(t('无法刷新电脑列表，请重试。'))
        return
      }
      const known = new Set(remoteNodes(before).map(node => node.nodeId))
      const issuedAt = Date.now()
      const ticket = await nodeApi.pair()
      if (alive.current) setPairing({ ticket, known, deadline: issuedAt + ticket.expiresInSeconds * 1000 })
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
      await nodeApi.revoke(node.nodeId)
      if (!alive.current) return
      setRevoking(null); setTyped('')
      await read()
    } catch (cause) {
      // 失败留在对话框：确认输入仍在，停在这里比假装撤销成功安全。
      if (alive.current) setError(revokeFailure(nodeErrorCode(cause)))
    } finally {
      acting.current = false
      if (alive.current) setBusy(false)
    }
  }

  const revokeTarget = revoking ? revokeConfirmTarget(revoking) : null
  const empty = list.nodes !== null && !remoteNodes(list.nodes).some(node => !node.revokedAt)
  const connect = <button type="button" className="ln-action is-primary" disabled={busy} onClick={() => setPairOpen(true)}>
    <Icon name="plus" size={15}/>{t('连接新电脑')}
  </button>
  return <>
    <section className="ln-device-list" aria-label={t('远程电脑')}>
      {!empty && <div className="ln-device-tools">{connect}</div>}
      {list.refreshError && <FormMessage error>{t('暂时无法刷新，正在显示上次的电脑列表。')}</FormMessage>}
      {list.readError
        ? <div className="ln-device-card ln-device-empty" role="alert">
          <strong>{listFailureDetail(list.readError)}</strong>
          <button type="button" className="ln-action" onClick={() => { void read() }}>{t('重新读取')}</button>
        </div>
        : list.nodes === null && <p role="status">{t('正在读取电脑列表…')}</p>}
      {list.nodes?.map(node => <DeviceCard key={node.nodeId} node={node} busy={busy}
        onRevoke={() => { setError(''); setTyped(''); setRevoking(node) }}/>)}
      {empty && <div className="ln-device-card ln-device-empty">
        <Icon name="computer" size={26}/>
        <strong>{t('还没有连接远程电脑')}</strong>
        {connect}
      </div>}
    </section>
    <SurfaceDialog open={pairOpen} title={t('连接新电脑')} theme={theme} className="ln-room-dialog ln-device-dialog" onClose={closePairing}>
      {pairOpen && <PairingWizard session={pairing} list={list} busy={busy} error={pairError}
        issue={() => { void issue() }} refresh={() => { void read() }} onClose={closePairing}/>}
    </SurfaceDialog>
    <SurfaceDialog
      open={revoking !== null}
      title={t('撤销这台电脑的配对？')}
      description={revoking && revoking.activeRunCount > 0
        ? t('这台电脑还有任务在运行。请输入电脑名确认撤销，已有文件会保留。')
        : t('这台电脑将不再接收任务，已有文件会保留。')}
      theme={theme}
      className="ln-room-dialog"
      onClose={() => { if (!busy) { setRevoking(null); setTyped('') } }}>
      <div className="ln-room-content">{revoking && <>
        <div className="ln-review-card">
          <h3>{revokeTarget?.expected ?? revoking.nodeId}</h3>
          <p>{roleLabel(revoking)} · {statusLabel(revoking).text} · {runSummary(revoking)}</p>
          <details><summary>{t('诊断详情')}</summary><small>{nodeMeta(revoking, Date.now())}</small></details>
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
