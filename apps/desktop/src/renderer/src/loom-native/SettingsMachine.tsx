// LOOM 设置工作台「本机与运行」的四个分区：运行端、外部工具、工作目录、设备。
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
  nodeMeta,
  pairFailure,
  pairingCommand,
  remoteNodes,
  revokeFailure,
  roleLabel,
  runSummary,
  statusLabel,
  type NodeListState
} from '../nodes-model'
import { runtimeInstallGuide } from '../runtime-install-guide'
import { ChoiceMenu, FormMessage, SurfaceDialog } from './Controls'
import { Icon, IconButton } from './icons'
import { createCapabilityPort } from './capability-service'
import { hostFeatureError, type NativeCapability, type NativeCatalog, type NativeKind, type NativePreview } from './host-services'
import { McpConnections } from './McpConnections'
import { sourceExplanation, sourceStateLabel } from './native-source-presentation'
import { PairedDevicesSection } from './PairedDevicesSection'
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

/** 设置面列出的四个执行引擎，顺序与轨道、向导一致。
 * `installable` 只说「LOOM 是否为这个引擎提供安装/连接/检查入口」：DSH 仍是候选身份，
 * 只显示主机上报的状态，不当作可安装的运行端。 */
export const RUNTIMES = [
  { value: 'claude-code-cli', label: 'Claude Code', mark: 'C', installable: true },
  { value: 'codex-cli', label: 'Codex', mark: '▧', installable: true },
  { value: 'deepseek-harness', label: 'DSH', mark: 'D', installable: false },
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

/** 只给官方指南：LOOM 不下载、不内置引擎，也不执行这条命令；
 * 它指向的是运行端状态本来就会引用的同一份官方安装说明。 */
export function RuntimeInstallHint({ runtimeKind, platform }: { runtimeKind: ProductRuntimeKind; platform: HostPlatformKey | null }) {
  const t = useUiText()
  const guide = runtimeInstallGuide(runtimeKind, platform)
  return <div className="ln-runtime-install-hint" data-runtime-install-hint={runtimeKind}>
    <p>{t('按官方指南安装。LOOM 不代为下载，也不内置该引擎；完成后点「重新发现」。')}</p>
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
        : Promise.reject(new Error(uiAttribute('当前连接未提供原生能力发现接口。')))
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
        ? t('已请求当前连接的电脑重新发现程序；下面显示的是重新读取到的结果。')
        : t('检查已返回；是否就绪以下方状态为准，不会自动切换助手或模型。'))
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
  return <div className="ln-settings-block">
    <div className="ln-panel-title">
      <div><h3>{t('你的 Agent')}</h3><small>{t('四种 AI 引擎，同一套协作体验。')}</small></div>
      <button type="button" className="ln-action" disabled={busy || loading} onClick={() => { setError(''); setPendingCheck('rescan') }}><Icon name="refresh" size={14}/>{t('重新发现')}</button>
    </div>
    {runtime?.status === 'error' && <FormMessage error>{runtime.message}</FormMessage>}
    {error && pendingCheck === null && <FormMessage error>{error}</FormMessage>}
    {notice && <FormMessage>{notice}</FormMessage>}
    {catalogError && <FormMessage error>{catalog
      ? t('原生能力清单这次没有读到，下面是上次读到的结果：{0}', catalogError)
      : t('原生能力清单这次没有读到：{0}', catalogError)}</FormMessage>}
    <div className="ln-runtime-cards">{visibleRuntimeEntries(runtime).map(entry => {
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
        <p>{entry.installable
          ? t('使用当前连接电脑上的原生客户端，不修改它自己的全局模型设置。')
          : t('这个引擎在 LOOM 里仍是候选，当前版本不提供安装、连接或检查入口。')}</p>
        {runtimeNeedsInstall(card) && entry.installable && <RuntimeInstallHint runtimeKind={entry.value} platform={platform}/>}
        <div className="ln-runtime-facts">
          <span>{t('版本')} <b>{card?.reportedVersion ?? t('尚未核验')}</b></span>
          <span>{t('模型')} <b>{card ? card.modelCatalog.modelCount : '—'}</b></span>
          <span>{t('能力')} <b>{resources ?? '—'}</b></span>
        </div>
        <details className="ln-native-source">
          <summary>{t('安装与检查详情')}</summary>
          <p>{card?.discovery.executablePath || program?.executablePath || t('暂无可确认的程序路径')}</p>
          <p>{card?.check.failure?.summary || card?.discovery.diagnosticCode || t('找到程序不等于账号、模型和执行权限已经就绪。')}</p>
        </details>
        {actions && <div className="ln-runtime-actions">
          <button type="button" className="ln-action" data-testid={`runtime-check-${entry.value}`} disabled={busy || !detected} title={detected ? undefined : t('当前连接的电脑还没有发现这个引擎的程序；先按官方指南安装。')} onClick={() => { setError(''); setPendingCheck(entry.value) }}>{t('检查可用性')}</button>
          <button type="button" className="ln-action" aria-label={t('{0} 连接设置', entry.label)} disabled={busy} onClick={() => setConnectionRuntime(entry.value)}>{t('连接设置')}</button>
          <button type="button" className="ln-action" onClick={() => onConnections(entry.value)}>{t('查看能力')}</button>
        </div>}
      </article>
    })}</div>
    <div className="ln-native-next">
      <div><strong>{t('给助手选择 AI 引擎和模型')}</strong><p>{t('同一位助手可以切换引擎；创建群聊不会自动启动任务。')}</p></div>
      <button type="button" className="ln-action is-primary" onClick={onManageAssistants}>{t('管理助手')}</button>
    </div>
    <SurfaceDialog
      open={pendingCheck !== null}
      title={pendingCheck === 'rescan' ? t('重新发现 AI 引擎？') : t('检查这个 Agent？')}
      description={t('由当前连接的电脑执行，不会发送工作任务，也不会更换模型。')}
      theme={theme}
      onClose={() => { if (!busy) setPendingCheck(null) }}
      className="ln-room-dialog">
      <div className="ln-room-content">
        <p className="ln-native-help">{pendingCheck === 'rescan'
          ? t('当前连接的电脑可能读取登录 Shell 的环境来寻找程序，不会修改四个客户端自己的配置。')
          : t('这项检查会启动原生 CLI，可能加载它已有的扩展或 Hook、访问它自己的登录态。检查结果与找到的路径分开显示。')}</p>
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
  </div>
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
  const [mcpDirty, setMcpDirty] = useState(false)
  const generation = useRef(0)
  const mutationEpoch = useRef(0)
  // 同步互斥位：一次只允许一条检查或导入在飞，重复点按不会发第二次请求。
  const acting = useRef(false)
  // 已经提交成功的技能身份：写失败后重试复用，不换新 id 再创建一次。
  const registered = useRef(new Map<string, string>())

  useEffect(() => { setRuntimeFilter(initialRuntime ?? 'all') }, [initialRuntime])
  useEffect(() => { onDirtyChange(mcpDirty) }, [mcpDirty, onDirtyChange])
  useEffect(() => () => { onDirtyChange(false) }, [onDirtyChange])

  const load = useCallback(async () => {
    const ticket = ++generation.current
    setLoading(true); setDiscoveryError('')
    try {
      if (!workbench) throw new Error(uiAttribute('当前连接未提供原生能力发现接口。'))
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
    void load()
    return () => { generation.current++; mutationEpoch.current++ }
  }, [load])

  const inspect = async (item: NativeCapability) => {
    if (acting.current || !workbench || imported.includes(item.sourceId)) return
    const ticket = mutationEpoch.current
    acting.current = true
    setBusy(true); setError(''); setNotice('')
    try {
      let next: ImportReview = { item, id: importRequestId() }
      if (item.kind === 'skill') {
        const folder = skillFolder(item.sourcePath)
        if (!folder) throw new Error(t('这条技能没有可检查的来源目录。'))
        const inspection = await capabilityPort.inspectSkill(folder)
        if (!sameSource(inspection.sourcePath, folder)) throw new Error(t('检查结果不属于这条来源，请重新读取后再试。'))
        if (!inspection.candidates.length) {
          throw new Error(inspection.rejectedCandidates[0]?.message || t('这次检查没有可导入的技能候选。'))
        }
        next = { ...next, inspection }
      } else if (item.kind === 'mcp') {
        const config = await readMcpConnections(client)
        if (config.status !== 'ready') throw new Error(config.message)
        next = { ...next, configDigest: config.configDigest }
      } else {
        const preview = await workbench.preview(item.sourceId, item.digest, threadId)
        // 预览必须对应这条来源与这个摘要；对不上宁可拒绝，也不保存别处的正文。
        if (preview.sourceId !== item.sourceId || preview.digest !== item.digest) throw new Error(t('预览不属于这条来源，请重新读取后再试。'))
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
        if (!frozen.inspection) throw new Error(t('还没有取得精确的导入检查，请重新检查。'))
        const candidate = frozen.inspection.candidates.find(row => row.name === candidateName)
        if (!candidate) throw new Error(t('这次检查里没有这个候选，请重新检查。'))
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
          if (result.status !== 'applied') throw new Error(result.message || t('导入结果没有被确认，未重新创建。'))
          if (!result.skillId) throw new Error(t('导入已提交，但没有返回技能身份；请重新读取核对，不要重复导入。'))
          skillId = result.skillId
          registered.current.set(key, skillId)
        }
        await capabilityPort.registerSkill(skillId)
      } else if (frozen.item.kind === 'mcp') {
        if (!frozen.configDigest) throw new Error(t('连接版本还没有读取，请重新检查。'))
        const result = await workbench.importMcp(frozen.item.sourceId, frozen.item.digest, frozen.configDigest, threadId)
        if (result.status === 'conflict') throw new Error(t('来源或连接版本已改变，请重新检查后再导入。'))
        if (result.status !== 'ok' || !result.serverId || result.enabled !== false || result.assignedAgentIds?.length) {
          throw new Error(t('没有确认连接以停用、未分配状态保存，请重新读取核对。'))
        }
      } else {
        const preview = frozen.preview
        if (!preview?.available || preview.truncated || !preview.content?.text) throw new Error(t('没有完整正文，不能导入截断或猜测的定义。'))
        const snippet = {
          id: `native-${frozen.id}`,
          name: frozen.item.name,
          body: preview.content.text,
          scope: 'cloud' as const,
          // 这行 note 写进 Core 的条目里，不是界面文案：固定中文模板，不随界面语言改写数据。
          note: `来自 ${RUNTIMES.find(row => row.value === frozen.item.runtime)?.label ?? frozen.item.runtime} · 显式导入`
        }
        if (frozen.item.kind === 'rule') await capabilityPort.putRule(snippet)
        else await capabilityPort.putHook(snippet)
      }
      if (ticket !== mutationEpoch.current) return
      setImported(current => current.includes(frozen.item.sourceId) ? current : [...current, frozen.item.sourceId])
      setReview(null)
      onChanged()
      setNotice(frozen.item.kind === 'mcp'
        ? t('连接已登记，默认停用且未分配给任何助手；到「MCP 连接」启用后再为助手勾选。')
        : t('已加入能力目录，没有自动启用；到「管理助手 → 能力」选择并保存。'))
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
  const filtered = items.filter(item => item.kind === kind
    && (runtimeFilter === 'all' || item.runtime === runtimeFilter)
    && `${item.name} ${item.sourcePath}`.toLocaleLowerCase().includes(needle))
  const countOf = (value: NativeKind): number | string => catalog
    ? items.filter(row => row.kind === value && (runtimeFilter === 'all' || row.runtime === runtimeFilter)).length
    : '—'
  const runtimeLabel = (value: string) => RUNTIMES.find(row => row.value === value)?.label ?? value

  return <>
    <section className="ln-settings-block" aria-label={t('客户端能力')}>
      <div className="ln-panel-title">
        <div><h3>{t('客户端已有的能力')}</h3><small>{t('读取客户端声明的目录与配置；不执行 Hook，不复制账号。')}</small></div>
        <IconButton icon="refresh" label={t('重新读取原生能力')} disabled={busy || loading} onClick={() => { void load() }}/>
      </div>
      <div className="ln-native-filter">
        <ChoiceMenu
          value={runtimeFilter}
          choices={[{ value: 'all', label: t('全部 AI 引擎') }, ...RUNTIMES.map(row => ({ value: row.value, label: row.label }))]}
          label={t('筛选能力的 AI 引擎')}
          theme={theme}
          disabled={busy}
          onChange={setRuntimeFilter}/>
        <label className="ln-cap-search"><Icon name="search" size={14}/><input value={query} onChange={event => setQuery(event.target.value)} aria-label={t('查找原生能力')} placeholder={t('搜索名称、来源…')}/></label>
      </div>
      <nav className="ln-segment-tabs" aria-label={t('原生能力类型')}>
        {(['skill', 'mcp', 'rule', 'hook'] as const).map(value => <button type="button" key={value} className={kind === value ? 'is-selected' : ''} aria-pressed={kind === value} onClick={() => setKind(value)}>{t(KIND_LABEL[value])}<small>{countOf(value)}</small></button>)}
      </nav>
      {error && <FormMessage error>{error}</FormMessage>}
      {notice && <FormMessage>{notice}</FormMessage>}
      {discoveryError && <FormMessage error>{catalog
        ? t('原生能力清单这次没有读到，下面是上次读到的结果：{0}', discoveryError)
        : t('原生能力清单暂时无法读取：{0}', discoveryError)}</FormMessage>}
      {loading && !catalog && <p className="ln-inspector-empty" aria-busy="true">{t('正在读取当前连接电脑提供的能力…')}</p>}
      {(!loading || catalog) && <>
        {filtered.map(item => <article className="ln-native-resource" key={item.sourceId}>
          <span className="ln-native-type"><Icon name={KIND_ICON[item.kind]} size={18}/></span>
          <div className="ln-native-resource-copy">
            <strong>{item.name}</strong>
            <p>{runtimeLabel(item.runtime)} · {item.sourceScope === 'project' ? t('当前项目') : t('用户配置')}</p>
            <details className="ln-native-source">
              <summary>{t('来源与兼容')}</summary>
              <p>{item.sourcePath}</p>
              <p>{item.import?.reason || t('导入后仍需为助手显式选择，不会自动执行。')}</p>
            </details>
          </div>
          <button
            type="button"
            className="ln-action"
            disabled={busy || imported.includes(item.sourceId) || (item.kind === 'hook' && !item.importable)}
            onClick={() => { void inspect(item) }}>
            {imported.includes(item.sourceId) ? t('已加入') : item.kind === 'hook' && !item.importable ? t('保留原生') : t('检查并导入')}
          </button>
        </article>)}
        {!filtered.length && !discoveryError && !loading && <div className="ln-native-empty">
          <Icon name={KIND_ICON[kind]} size={28}/>
          <strong>{t('没有发现这一类能力')}</strong>
          <p>{t('这里只显示当前连接电脑提供的配置，不是浏览器所在设备的文件。')}</p>
        </div>}
        {catalog?.sources && <details className="ln-native-source ln-source-diagnostics">
          <summary>{t('扫描了哪些来源 · {0} 项', catalog.sources.length)}</summary>
          {catalog.sources.filter(item => runtimeFilter === 'all' || item.runtime === runtimeFilter).map((item, index) => <div key={index}>
            <strong>{runtimeLabel(item.runtime)} · {sourceStateLabel(item)}</strong>
            <p>{sourceExplanation(item)}</p>
            {item.path !== '<declared>' && <small>{item.path}</small>}
          </div>)}
        </details>}
        {!!catalog?.errors.length && <details className="ln-native-source">
          <summary>{t('{0} 项来源读取提示', catalog.errors.length)}</summary>
          {catalog.errors.map((row, index) => <p key={index}>{runtimeLabel(row.runtime ?? '')} · {row.code}</p>)}
        </details>}
        {catalog?.truncated.limitHit && <FormMessage>{t('已达到本次扫描边界，结果是部分列表；没有扩大到未声明目录。')}</FormMessage>}
      </>}
    </section>
    <section className="ln-settings-block" aria-label={t('MCP 连接')}>
      <McpConnections client={client} theme={theme} onChanged={onChanged} onDirty={setMcpDirty}/>
    </section>
    <SurfaceDialog
      open={review !== null}
      title={t('确认导入这项能力')}
      description={t('保留原生来源；只加入 LOOM 目录，不自动启用，也不授予额外权限。')}
      theme={theme}
      onClose={() => { if (!busy) setReview(null) }}
      className="ln-room-dialog">
      <div className="ln-room-content">{review && <>
        <div className="ln-review-card">
          <h3>{review.item.name}</h3>
          <p>{review.item.sourcePath}</p>
          <p>{t('来源 AI 引擎：{0}', runtimeLabel(review.item.runtime))}</p>
          {review.inspection && <p>{t('检查入口：{0}', review.inspection.sourcePath)}</p>}
          {review.item.kind === 'mcp' && review.item.masked && maskedSummary(review.item.masked) && <p>{t('当前连接电脑脱敏后的定义：{0}', maskedSummary(review.item.masked))}</p>}
          {review.item.kind === 'mcp'
            ? <p>{t('连接正文与账号值保留在当前连接的电脑。导入后默认停用、未分配；密钥不会出现在这个页面。')}</p>
            : review.preview?.available
              ? <pre>{review.preview.content?.text}</pre>
              : review.preview ? <p>{review.preview.reason?.message || t('原生定义不支持直接导入。')}</p> : null}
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
        {review.item.kind === 'hook' && <FormMessage>{t('Hook 只建立为未审阅条目；勾选给助手前仍需单独审阅正文和范围。')}</FormMessage>}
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

/** 设备：登录设备（Host 的 Web 登录登记）+ 这份 Core 的执行节点。
 * 节点表只来自 `environment.nodes.list()`：第一次读不到就不画节点，之后刷新失败保留上次的列表；
 * 本机行由 Core 自己的 `role` 判定，不猜硬件、在线或「当前设备」。
 * 撤销沿用既有契约：本机不可撤销，空闲节点普通确认，有在途执行时必须输入节点名。 */
export function DeviceSection({ environment, theme }: SettingsMachineProps) {
  const t = useUiText()
  const nodeApi = environment.nodes
  const [list, setList] = useState<NodeListState>(EMPTY_NODE_LIST)
  const [pairOpen, setPairOpen] = useState(false)
  const [pairing, setPairing] = useState<ExecutionNodePairing | null>(null)
  const [pairError, setPairError] = useState('')
  const [revoking, setRevoking] = useState<ExecutionNodeRecord | null>(null)
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const alive = useRef(true)
  // 配对与撤销都是真实的主机写入：同一个互斥位保证不会并发发两次。
  const acting = useRef(false)

  const read = useCallback(async () => {
    try {
      const value = await nodeApi.list()
      if (!alive.current) return
      if (!value || !Array.isArray(value.nodes)) {
        setList(current => applyListResult(current, { ok: false, code: 'nodes_unreadable' }))
        return
      }
      setList(current => applyListResult(current, { ok: true, nodes: value.nodes }))
    } catch (cause) {
      if (alive.current) setList(current => applyListResult(current, { ok: false, code: nodeErrorCode(cause) }))
    }
  }, [nodeApi])

  useEffect(() => {
    alive.current = true
    void read()
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void read()
    }, NODE_LIST_POLL_MS)
    const wake = () => { if (typeof document === 'undefined' || !document.hidden) void read() }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', wake)
    return () => {
      alive.current = false
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', wake)
    }
  }, [read])

  const openPairing = async () => {
    if (acting.current) return
    acting.current = true
    setBusy(true); setPairing(null); setPairError(''); setError('')
    try {
      const ticket = await nodeApi.pair()
      if (alive.current) setPairing(ticket)
    } catch (cause) {
      if (alive.current) setPairError(nodeErrorCode(cause) === 'nodes_unavailable'
        ? t('LOOM 服务的设备连接尚未开启，请在远程连接里开启 Web 服务后重新读取。')
        : pairFailure(nodeErrorCode(cause)))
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

  const nodes = list.nodes
  const readError = list.readError
  const refreshError = list.refreshError
  // 提示、placeholder、按钮 disabled 与提交 handler 读同一个 expected。
  const revokeTarget = revoking ? revokeConfirmTarget(revoking) : null
  const rows = nodes ?? []
  const now = Date.now()
  const empty = nodes !== null && remoteNodes(nodes).length === 0
  return <>
    <PairedDevicesSection environment={environment} theme={theme}/>
    <section className="ln-settings-block" aria-label={t('执行设备')}>
      <div className="ln-panel-title">
        <div><h3>{t('执行设备')}</h3><small>{t('本机与配对电脑都连接到这份 LOOM 服务，任务各自在自己的工作区里执行。')}</small></div>
        <button type="button" className="ln-action" disabled={busy} onClick={() => { setPairOpen(true); void openPairing() }}><Icon name="plus" size={14}/>{t('连接另一台电脑')}</button>
      </div>
      {refreshError && <FormMessage error>{t('执行设备列表暂时无法刷新，已保留上次读到的列表。')}</FormMessage>}
      {readError
        ? <div className="ln-native-empty" role="alert">
          <Icon name="computer" size={28}/>
          <strong>{t('执行设备列表读取失败')}</strong>
          <p>{readError === 'nodes_unavailable'
            ? t('LOOM 服务的设备连接尚未开启，请在远程连接里开启 Web 服务后重新读取。')
            : listFailureDetail(readError)}</p>
          <button type="button" className="ln-action" onClick={() => { void read() }}>{t('重新读取')}</button>
        </div>
        : <>
          {rows.map(node => {
            const state = statusLabel(node)
            const local = node.role === 'local'
            const revoked = node.revokedAt !== null
            const blockedReason = local
              ? t('本机执行设备随 LOOM 服务运行，不能单独撤销。')
              : !node.revocable ? t('LOOM 服务未允许撤销这台执行设备。') : undefined
            return <article className="ln-native-resource" key={node.nodeId} data-node-id={node.nodeId} data-node-status={node.status} data-node-role={node.role}>
              <span className="ln-native-type"><Icon name="computer" size={19}/></span>
              <div className="ln-native-resource-copy">
                <strong>{node.displayName || node.nodeId}</strong>
                <p>{roleLabel(node)} · {state.text} · {runSummary(node)}</p>
                <details><summary>{t('诊断详情')}</summary><small>{nodeMeta(node, now)}</small></details>
                {node.clis.length > 0 ? <details className="ln-native-source">
                  <summary>{t('这台设备报告的 AI 引擎 · {0} 项', node.clis.length)}</summary>
                  {node.clis.map(cli => <p key={`${cli.adapterKind}:${cli.path}`}>
                    {cli.adapterKind} · {cli.version || t('版本未上报')} · {cliPresentation(node, cli, now).status}
                    <br/><small>{cli.path}</small>
                  </p>)}
                </details> : !local && <p className="ln-native-source">{t('AI 引擎')}：{t('未安装')}</p>}
              </div>
              <button
                type="button"
                className="ln-action"
                disabled={busy || revoked || blockedReason !== undefined}
                title={blockedReason}
                onClick={() => { setError(''); setTyped(''); setRevoking(node) }}>
                {revoked ? t('已撤销') : t('撤销配对')}
              </button>
            </article>
          })}
          {empty && <div className="ln-native-empty">
            <Icon name="computer" size={28}/>
            <strong>{t('还没有连接的执行设备')}</strong>
            <p>{t('在另一台电脑运行配对命令即可连接；本机执行设备由 LOOM 服务报告。')}</p>
          </div>}
        </>}
      <p className="ln-native-help">{t('配对执行设备不会自动开放远程屏幕。要控制的电脑必须提供屏控并单独授权；工作位置还需要为助手选择已准备好的工作区。')}</p>
    </section>
    <SurfaceDialog
      open={pairOpen}
      title={t('连接执行设备')}
      description={t('配对码只交给你信任的机器；这个页面不会替你安装软件，也不会复制账号。')}
      theme={theme}
      className="ln-room-dialog"
      onClose={() => { if (!busy) { setPairOpen(false); setPairError('') } }}>
      <div className="ln-room-content">
        {!pairing && !pairError && <p className="ln-native-help" aria-busy="true">{t('正在生成配对码…')}</p>}
        {pairError && <FormMessage error>{pairError}</FormMessage>}
        {pairing && <>
          <div className="ln-pair-code">{pairing.pairingCode}</div>
          <p className="ln-native-help">{t('有效期 {0} 秒。执行设备必须能够访问下面的 LOOM 服务地址。', pairing.expiresInSeconds)}</p>
          <code className="ln-pair-origin">{pairing.connectUrl}</code>
          <div className="ln-review-card">
            <h3>{t('在另一台电脑上运行')}</h3>
            <pre>{pairingCommand(pairing)}</pre>
          </div>
          {pairing.reachabilityWarning && <FormMessage>{t('当前地址来自本机监听设置，其他电脑可能无法访问。请先配置可到达、受认证的 LOOM 服务地址，不要关闭认证。')}</FormMessage>}
        </>}
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" disabled={busy} onClick={() => { setPairOpen(false); setPairError('') }}>{t('关闭')}</button>
        </footer>
      </div>
    </SurfaceDialog>
    <SurfaceDialog
      open={revoking !== null}
      title={t('撤销这台执行设备的配对？')}
      description={revoking && revoking.activeRunCount > 0
        ? t('这台设备还有进行中的任务。输入设备名才能继续：配对凭据立即失效，进行中的进程由设备自行结束并报告；磁盘上的文件仍然保留。')
        : t('令牌立即失效，不能再领新任务。磁盘上的文件仍然保留。')}
      theme={theme}
      className="ln-room-dialog"
      onClose={() => { if (!busy) { setRevoking(null); setTyped('') } }}>
      <div className="ln-room-content">{revoking && <>
        <div className="ln-review-card">
          <h3>{revokeTarget?.expected ?? revoking.nodeId}</h3>
          <p>{roleLabel(revoking)} · {statusLabel(revoking).text} · {runSummary(revoking)}</p>
          <details><summary>{t('诊断详情')}</summary><small>{nodeMeta(revoking, now)}</small></details>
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
