// 诊断页重建出处：
// - mikka-current@250d245159ca82b8879ffa5fc7b0c5a2d78e2f1d components/settings/primitives.tsx:55-73、
//   75-106（已读：分区 = 标题/说明/动作槽 + 细线行；行 = 左标题描述、右控件）：本文件据此把原来的
//   「页头 + 裸列表」重排成 摘要事实行 → 问题 → 结果分组；诊断/修复的领域规则仍由 diagnostic* 助手推导
//   （上游无对应实现，本仓自定）。
// - 行内按钮改用 product.css 的 .ln-action（主操作 .is-primary），不再用旧壳 primary/quiet-button。
import './diagnostics-avatar.css'
import { LegacyEnvironmentIssue } from './LegacyEnvironmentIssue'
import { useThreadClient, type ThreadClient } from './camp-client'
import { newCommandId } from '../../shared/command-id'
import { writeClipboardText } from './clipboard'
import { readErrorMessage } from './error-message'
import { Fragment, useEffect, useId, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ASSISTANT_RUNTIME_KINDS } from './loom-native/assistant-service'
import { readRuntimeErrors, subscribeRuntimeErrors, type RuntimeErrorEntry } from './runtime-error-log'
import type {
  AdapterKind,
  DiagnosticCheck,
  DiagnosticGroup,
  DiagnosticsReport,
  DiagnosticStatus,
  StoredCommandResult
} from '@contracts'
import { revealInFileManagerLabel } from './renderer-platform'
import { requestProductRuntimeCheck } from './runtime-check'
import { UiText, getInterfaceLanguage, uiAttribute } from './interface-language'
import { SettingRow, SettingsLoading, SettingsSection } from './loom-native/SettingsPrimitives'
import { Icon } from './loom-native/icons'
import { FormMessage } from './loom-native/Controls'

export type DiagnosticFilter = 'all' | DiagnosticStatus
type Notice = {
  tone: 'success' | 'attention' | 'info'
  title: string
  detail: string
  exportPath?: string
}

export type DiagnosticAction =
  | { kind: 'cleanup_legacy_skill'; label: string }
  | { kind: 'repair_mcp'; label: string }
  | { kind: 'open_mcp'; label: string }
  | { kind: 'retry_runtime'; label: string; runtimeKind: AdapterKind }
  | { kind: 'open_runtime'; label: string; runtimeKind: AdapterKind }
  | { kind: 'export'; label: string }

const GROUP_ORDER: DiagnosticGroup[] = [
  'local_dependencies',
  'managed_content',
  'agent_runtimes'
]

const STATUS_META: Record<DiagnosticStatus, { label: string }> = {
  ok: { label:"正常" },
  attention: { label:"需要处理" },
  unknown: { label:"暂时无法确认" }
}

type LegacyCleanupResult = {
  removed: number
  alreadyMissing: number
  retainedActiveRun: number
  retainedInaccessible: number
  retainedUnverified: number
  remaining: number
}

function legacyCleanupMessage(result: LegacyCleanupResult): string {
  const retained = [
    result.retainedActiveRun ? uiAttribute("{0} 个正在使用", String(result.retainedActiveRun)) : null,
    result.retainedInaccessible ? uiAttribute("{0} 个无法访问", String(result.retainedInaccessible)) : null,
    result.retainedUnverified ? uiAttribute("{0} 个来源不明", String(result.retainedUnverified)) : null
  ].filter(Boolean)
  return uiAttribute("已清理 {0} 个旧技能入口{1}{2}", String(result.removed), result.alreadyMissing ? uiAttribute('，移除了 {0} 条失效记录', result.alreadyMissing) : '', retained.length ? uiAttribute('；已保留：{0}', retained.join(uiAttribute('、'))) : '')
}

function includedCheck(check: DiagnosticCheck): boolean {
  return check.group !== 'agent_runtimes' ||
    ASSISTANT_RUNTIME_KINDS.some(kind => kind === check.subjectId) ||
    Number(factValue(check, 'usedByMemberCount')) > 0
}

/** Keep the complete report, not a status-filtered view or the shareable export. */
export function diagnosticClipboardText(report: DiagnosticsReport, errors = readRuntimeErrors()): string {
  return [
    `LOOM · ${report.checkedAt} · v${report.schemaVersion}`,
    summarySentence(report),
    ...report.checks.map(check => [
      '',
      `[${check.status}] ${check.label} (${check.id})`,
      `${check.code} · ${check.observedAt} · stale=${check.stale}`,
      [check.group, check.subjectKind, check.subjectId].filter(value => value !== null).join(' / '),
      check.detail,
      ...check.facts.map(({ key, value }) => `  ${key}: ${value}`)
    ].join('\n')),
    ...errors.map(error => [
      '', `[renderer] ${error.time} · ${error.kind}`, error.message, error.stack
    ].join('\n'))
  ].join('\n')
}

export function RecentErrors({ check, errors }: {
  check?: DiagnosticCheck
  errors: readonly RuntimeErrorEntry[]
}): React.JSX.Element | null {
  if (!check && !errors.length) return null
  const events = [
    ...(check?.facts ?? []).map(({ key: time, value: text }) => ({ time, text, renderer: false })),
    ...errors.map(({ time, message, stack }) => ({
      time, text: stack ? message + '\n' + stack : message, renderer: true
    }))
  ].sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
  const warning = events.length > 0 || check?.status === 'attention'
  const title = uiAttribute('最近错误与崩溃日志')
  if (!warning) return <div className="ln-recent-errors">{title} · {check && diagnosticCheckDetail(check)}</div>
  return <details key={events[0]?.time} className="ln-recent-errors" open>
    <summary>{title}<span className="ln-error-count">{events.length || uiAttribute('需要处理')}</span></summary>
    {!events.length && <p>{check?.detail}</p>}
    {events.map(({ time, text, renderer }, index) => {
      const [first, ...lines] = text.split('\n')
      // Only service records have a component prefix. Keep any later separators in the message.
      const split = renderer ? -1 : first.indexOf(' · ')
      const source = renderer ? uiAttribute('界面') : split > 0 ? first.slice(0, split) : null
      return <div className="ln-error-entry" key={index}>
        <div className="ln-error-meta">
          {source && <strong>{source}</strong>}
          <time dateTime={time}>{formatTimestamp(time)}</time>
        </div>
        <p>{split > 0 ? first.slice(split + 3) : first}</p>
        {lines.length > 0 && <details className="ln-error-trace">
          <summary>{uiAttribute('技术细节')}</summary>
          <code>{lines.join('\n')}</code>
        </details>}
      </div>
    })}
  </details>
}

export function DiagnosticsOverview({ report }: { report: DiagnosticsReport }): React.JSX.Element {
  const byId = (id: string) => report.checks.find(check => check.id === id)
  const directory = byId('data-directory')
  const free = Number(directory && (factValue(directory, 'freeBytes') || NaN))
  const total = Number(directory && (factValue(directory, 'totalBytes') || NaN))
  const hasSpace = Number.isFinite(total) && total > 0 && free >= 0 && free <= total
  const gb = (bytes: number) => (bytes / 1e9).toLocaleString(getInterfaceLanguage() === 'en' ? 'en-US' : 'zh-CN', { maximumFractionDigits: 2 })
  const extensions = report.checks.filter(check =>
    (check.group === 'agent_runtimes' && includedCheck(check)) || check.group === 'managed_content'
  )
  const attention = extensions.filter(check => check.status === 'attention').length
  const unknown = extensions.filter(check => check.status === 'unknown').length
  const state = attention ? 'attention' : unknown || !extensions.length ? 'unknown' : 'ok'
  const cards = [
    { key: 'core', title: uiAttribute('LOOM 服务') },
    { key: 'database', title: uiAttribute('数据库完整性') },
    { key: 'data-directory', title: uiAttribute('数据目录与磁盘') },
    { key: 'extensions', title: uiAttribute('AI 引擎与扩展') }
  ]
  return <div className="ln-health-grid">
    {cards.map(({ key, title }) => {
      const check = byId(key)
      const status = key === 'extensions' ? state : check?.status ?? 'unknown'
      const description = key === 'extensions' && extensions.length
        ? summaryLabel(extensions.length - attention - unknown, attention, unknown)
        : check ? diagnosticCheckDetail(check) : uiAttribute('暂时无法确认')
      return <article key={key} className="ln-health-card" data-status={status}>
        <h3><i aria-hidden="true" />{title}</h3>
        <span>{description}</span>
        {key === 'data-directory' && hasSpace && <>
          <progress aria-label={uiAttribute('磁盘已用空间')} max={total} value={total - free} />
          <small>{uiAttribute('可用 {0} GB / 共 {1} GB', gb(free), gb(total))}</small>
        </>}
      </article>
    })}
  </div>
}

export function DiagnosticsCenter({
  onNavigate,
  platform = 'darwin'
}: {
  onNavigate(section: 'mcp' | 'runtime', runtimeKind?: AdapterKind): void
  platform?: NodeJS.Platform
}): React.JSX.Element {
  const client = useThreadClient()
  const errors = useSyncExternalStore(subscribeRuntimeErrors, readRuntimeErrors, readRuntimeErrors)
  const [report, setReport] = useState<DiagnosticsReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [running, setRunning] = useState(false)
  const [repairingId, setRepairingId] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1800)
    return () => window.clearTimeout(timer)
  }, [copied])

  const [filter, setFilter] = useState<DiagnosticFilter>('all')
  const [initialError, setInitialError] = useState<string | null>(null)
  const [recoveryError, setRecoveryError] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [legacyCleanupResult, setLegacyCleanupResult] = useState<LegacyCleanupResult | null>(null)

  useEffect(() => {
    let cancelled = false
    setReport(null)
    setLoading(true)
    setCopied(false)
    setNotice(null)
    setRecoveryError(null)
    void readReport(client)
      .then((next) => {
        if (!cancelled) {
          setReport(next)
          setInitialError(null)
        }
      })
      .catch((error) => {
        if (!cancelled) setInitialError(errorMessage(error))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => { cancelled = true }
  }, [client])

  const issues = useMemo(
    () => report?.checks.filter((check) => check.status === 'attention' && check.id !== 'recent-errors') ?? [],
    [report]
  )
  const disabled = loading || running || repairingId !== null || exporting

  const copyReport = async (): Promise<void> => {
    if (disabled || !report) return
    const ok = await writeClipboardText(diagnosticClipboardText(report))
    setCopied(ok)
    if (!ok) setNotice({ tone: 'attention', title: uiAttribute('无法复制'), detail: uiAttribute('允许 LOOM 访问剪贴板后再试') })
    else setNotice(previous => previous?.title === uiAttribute('无法复制') ? null : previous)
  }

  const runFullCheck = async (): Promise<void> => {
    if (disabled) return
    setCopied(false)
    setRunning(true)
    setRecoveryError(null)
    setNotice(null)
    try {
      const next = await readReport(client)
      setReport(next)
      setInitialError(null)
      setNotice({
        tone: next.summary.attention > 0 || next.summary.unknown > 0 ? 'info' : 'success',
        title:uiAttribute("检测完成"),
        detail: summaryLabel(next.summary.ok, next.summary.attention, next.summary.unknown)
      })
    } catch (error) {
      const message = errorMessage(error)
      if (report) setRecoveryError(message)
      else setInitialError(message)
    } finally {
      setRunning(false)
    }
  }

  const exportDiagnostics = async (): Promise<void> => {
    if (disabled) return
    setExporting(true)
    setNotice(null)
    try {
      const { exported, path } = await client.exportDiagnostics()
      if (exported) {
        setNotice({
          tone: 'success',
          title:uiAttribute("诊断包已导出"),
          detail:uiAttribute("诊断包中的敏感信息已隐藏"),
          exportPath: path
        })
      } else {
        setNotice({ tone: 'info', title: uiAttribute('导出已取消'), detail: '' })
      }
    } catch (error) {
      setNotice({ tone: 'attention', title:uiAttribute("导出失败"), detail: errorMessage(error) })
    } finally {
      setExporting(false)
    }
  }

  const executeAction = async (check: DiagnosticCheck): Promise<void> => {
    const action = diagnosticActionForCheck(check)
    if (!action || disabled) return
    if (action.kind === 'open_mcp') {
      onNavigate('mcp')
      return
    }
    if (action.kind === 'open_runtime') {
      onNavigate('runtime', action.runtimeKind)
      return
    }
    if (action.kind === 'export') {
      await exportDiagnostics()
      return
    }

    setRepairingId(check.id)
    setNotice(null)
    setRecoveryError(null)
    if (action.kind === 'cleanup_legacy_skill') setLegacyCleanupResult(null)
    try {
      let cleanupResult: LegacyCleanupResult | null = null
      if (action.kind === 'cleanup_legacy_skill') {
        const result = await client.request<StoredCommandResult>('skills.cleanupLegacyEntries', {
          commandId: newCommandId(),
          command: {}
        })
        assertApplied(result)
        cleanupResult = result.payload as LegacyCleanupResult
        setLegacyCleanupResult(cleanupResult)
      } else if (action.kind === 'repair_mcp') {
        await client.request('mcp.config.repairPermissions')
      } else {
        await requestProductRuntimeCheck(action.runtimeKind, client.request)
      }

      const next = action.kind === 'retry_runtime'
        ? await waitForRuntimeResult(check.id, client)
        : await readReport(client)
      setReport(next)
      const rechecked = next.checks.find((candidate) => candidate.id === check.id)
      if (rechecked?.status === 'ok') {
        setNotice({
          tone: 'success',
          title: action.kind === 'cleanup_legacy_skill' ?uiAttribute("已清理旧技能入口") : action.kind === 'repair_mcp' ?uiAttribute("MCP 权限已修复") :uiAttribute("AI 引擎检测完成"),
          detail: action.kind === 'cleanup_legacy_skill' && cleanupResult
            ? legacyCleanupMessage(cleanupResult)
            :uiAttribute("这一项已恢复正常")
        })
      } else if (rechecked?.status === 'unknown') {
        setNotice({
          tone: 'info',
          title:uiAttribute("还无法确认结果"),
          detail:uiAttribute("请稍后重新检测")
        })
      } else {
        setNotice({
          tone: 'attention',
          title:uiAttribute("问题还没解决"),
          detail: action.kind === 'cleanup_legacy_skill'
            ?uiAttribute("正在使用或来源不明的入口已保留")
            :uiAttribute("请查看最新检测结果")
        })
      }
    } catch (error) {
      if (action.kind === 'cleanup_legacy_skill') {
        try { setReport(await readReport(client)) }
        catch { /* Keep the last successful report when a fresh check is unavailable. */ }
      }
      setNotice({
        tone: 'attention',
        title:uiAttribute("操作未完成"),
        detail: uiAttribute("{0} · 已保留上次检测结果", String(errorMessage(error)))
      })
    } finally {
      setRepairingId(null)
    }
  }

  return <>
    <SettingsSection className="ln-diagnostics ln-diagnostics-summary" id="diagnostics-summary" title={uiAttribute("健康总览")}
      description={report ? `${diagnosticsSummaryTitle(report, recoveryError !== null)} · ${formatTimestamp(report.checkedAt)}` : undefined}
      action={<>
        <button className="ln-action" type="button" onClick={() => void exportDiagnostics()} disabled={disabled}>
          {exporting ? uiAttribute("正在导出…") : uiAttribute("导出诊断包")}
        </button>
        <button className="ln-action" type="button" onClick={() => void copyReport()} disabled={disabled || !report} aria-live="polite">
          {copied ? uiAttribute("✓ 已复制") : uiAttribute("复制排障摘要")}
        </button>
        <button className="ln-action is-primary" type="button" onClick={() => void runFullCheck()} disabled={disabled}>
          {running ? uiAttribute("正在检测…") : uiAttribute("重新检测")}
        </button>
      </>}>
      {loading && <SettingsLoading label={uiAttribute("正在读取诊断结果")} rows={4} />}
      {!loading && initialError && !report && <FormMessage error>
        <UiText zh={"无法读取诊断结果"} />：{initialError}
      </FormMessage>}
      {report && <DiagnosticsOverview report={report} />}
      <RecentErrors check={report?.checks.find(check => check.id === 'recent-errors')} errors={errors} />
      {recoveryError && <FormMessage error>
        <strong><UiText zh={"检测未完成，仍显示上次结果"} /></strong> · {recoveryError}
      </FormMessage>}
      {notice && <FormMessage error={notice.tone === 'attention'}>
        <strong>{notice.title}</strong>
        {notice.detail && <span>：{notice.detail}</span>}
        {notice.exportPath && client.revealDiagnosticsExport && <>
          {' '}<button className="ln-action" type="button" onClick={() => {
            void client.revealDiagnosticsExport?.(notice.exportPath!).catch(error => {
              setNotice({ tone: 'attention', title: uiAttribute('未能显示导出的文件'), detail: errorMessage(error), exportPath: notice.exportPath })
            })
          }}>{revealInFileManagerLabel(platform)}</button>
        </>}
        {' '}<button className="ln-icon-button" type="button" aria-label={uiAttribute("关闭提示")} onClick={() => setNotice(null)}><Icon name="close" /></button>
      </FormMessage>}
    </SettingsSection>

    {report && (issues.length > 0 || report.checks.some(check => check.subjectKind === 'legacy_runtime_environment' && check.status === 'ok')) &&
      <SettingsSection className="ln-diagnostics ln-diagnostics-issues" id="diagnostics-issues" title={issues.length ? uiAttribute("需要处理") : uiAttribute("旧配置")}>
        {issues.map((check) => (
            check.subjectKind === 'legacy_runtime_environment'
              ? <div key={check.id}>
                  <LegacyEnvironmentIssue check={check} disabled={disabled} onHandled={async () => setReport(await readReport(client))} />
                </div>
              : <DiagnosticIssue
                  key={check.id}
                  check={check}
                  action={diagnosticActionForCheck(check)}
                  busy={repairingId === check.id}
                  disabled={disabled}
                  onAction={() => void executeAction(check)}
                  legacyCleanupResult={check.id === 'legacy-skill-entries' ? legacyCleanupResult : null}
                />
          ))}
      {report.checks.some((check) => check.subjectKind === 'legacy_runtime_environment' && check.status === 'ok') && <details className="ln-native-source">
        <summary><UiText zh={"已处理的旧环境变量"} /></summary>
        <div>{report.checks.filter((check) => check.subjectKind === 'legacy_runtime_environment' && check.status === 'ok').map((check) => <LegacyEnvironmentIssue key={check.id} check={check} disabled={disabled} onHandled={async () => {}} />)}</div>
      </details>}
    </SettingsSection>}

    {report && <DiagnosticsResults
      report={report}
      filter={filter}
      disabled={disabled}
      repairingId={repairingId}
      onFilter={setFilter}
      onAction={(check) => void executeAction(check)}
    />}
  </>
}

/** 摘要标题只说事实：健康 / 恢复 / 计数，绝不把未知说成成功。 */
function diagnosticsSummaryTitle(report: DiagnosticsReport, recovery: boolean): string {
  const summary = report.summary
  const healthy = summary.attention === 0 && summary.unknown === 0
  return recovery
    ? uiAttribute("上次检测结果")
    : healthy
      ? uiAttribute("未发现问题")
      : summary.attention === 0
        ? uiAttribute("{0} 项暂时无法确认", String(summary.unknown))
        : uiAttribute("{0} 项需要处理{1}", String(summary.attention), summary.unknown ? uiAttribute('，{0} 项暂时无法确认', summary.unknown) : '')
}

function DiagnosticRow({
  check,
  title,
  description,
  status,
  showDetails = true,
  children
}: {
  check: DiagnosticCheck
  title: string
  description?: ReactNode
  status: DiagnosticStatus
  showDetails?: boolean
  children?: ReactNode
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const detailId = useId()
  return <SettingRow title={title} description={description}
    details={showDetails ? <DiagnosticDetails check={check} id={detailId} open={open}/> : undefined}>
    <DiagnosticStatusIcon status={status} />
    {children}
    {showDetails && <DiagnosticDetailsToggle open={open} detailId={detailId} onToggle={() => setOpen(value => !value)}/>}
  </SettingRow>
}

export function DiagnosticIssue({
  check,
  action,
  busy,
  disabled,
  onAction,
  legacyCleanupResult
}: {
  check: DiagnosticCheck
  action: DiagnosticAction | null
  busy: boolean
  disabled: boolean
  onAction(): void
  legacyCleanupResult: LegacyCleanupResult | null
}): React.JSX.Element {
  const copy = diagnosticIssueCopy(check)
  const repair = action?.kind.startsWith('repair_') || action?.kind === 'cleanup_legacy_skill'
  return <DiagnosticRow check={check} title={copy.title} description={<>
    {copy.reason}<br />{copy.impact}
    {legacyCleanupResult && <> · {legacyCleanupMessage(legacyCleanupResult)}</>}
  </>} status="attention" showDetails={check.id !== 'legacy-skill-entries'}>
    {action && <button className={repair ? 'ln-action is-primary' : 'ln-action'} type="button" onClick={onAction} disabled={disabled}>{busy ? uiAttribute("正在处理…") : action.label}</button>}
  </DiagnosticRow>
}

function DiagnosticsResults({
  report,
  filter,
  disabled,
  repairingId,
  onFilter,
  onAction
}: {
  report: DiagnosticsReport
  filter: DiagnosticFilter
  disabled: boolean
  repairingId: string | null
  onFilter(filter: DiagnosticFilter): void
  onAction(check: DiagnosticCheck): void
}): React.JSX.Element {
  const visible = diagnosticChecksForFilter(report.checks, filter)
  return <SettingsSection className="ln-diagnostics ln-diagnostics-results" id="diagnostics-results" title={uiAttribute("完整检查结果")}>
    <div className="ln-native-filter">
      <div className="ln-segment-tabs" role="group" aria-label={uiAttribute("筛选检查结果")}>
        {([['all', '全部'], ['attention', '需要处理'], ['ok', '正常'], ['unknown', '暂时无法确认']] as const).map(([value, label]) => (
          <button key={value} className={filter === value ? 'is-selected' : ''} type="button" aria-pressed={filter === value} onClick={() => onFilter(value)}>{uiAttribute(label)}</button>
        ))}
      </div>
      <small className="ln-settings-value"><UiText zh={"更新于 "} />{formatTimestamp(report.checkedAt)}</small>
    </div>
    {GROUP_ORDER.map((group) => {
      const checks = visible.filter((check) => check.group === group)
      if (checks.length === 0) return null
      return <Fragment key={group}>
        <div className="ln-panel-title"><div><h3>{groupLabel(group)}</h3><small>{checks.length}<UiText zh={" 项"} /></small></div></div>
        {checks.map((check) => <DiagnosticResultRow
          key={check.id}
          check={check}
          disabled={disabled}
          busy={repairingId === check.id}
          onAction={() => onAction(check)}
        />)}
      </Fragment>
    })}
    {visible.length === 0 && <p className="ln-native-help"><UiText zh={"当前筛选条件下没有检查结果"} /></p>}
  </SettingsSection>
}

export function DiagnosticResultRow({
  check,
  disabled,
  busy,
  onAction
}: {
  check: DiagnosticCheck
  disabled: boolean
  busy: boolean
  onAction(): void
}): React.JSX.Element {
  const action = resultActionForCheck(check)
  const label = uiAttribute(STATUS_META[check.status].label)
  const detail = diagnosticCheckDetail(check)
  return <DiagnosticRow check={check} title={uiAttribute(check.label)}
    description={detail && detail !== label ? `${label} · ${detail}` : label}
    status={check.status} showDetails={check.id !== 'recent-errors'}>
    {action && <button className="ln-action" type="button" disabled={disabled} onClick={onAction}>{busy ? uiAttribute("正在处理…") : action.label}</button>}
  </DiagnosticRow>
}

function DiagnosticDetailsToggle({ open, detailId, onToggle }: {
  open: boolean
  detailId: string
  onToggle(): void
}): React.JSX.Element {
  return <button type="button" className="ln-action" aria-expanded={open} aria-controls={detailId} onClick={onToggle}>
    <Icon name={open ? 'down' : 'right'} size={14} style={{ flexShrink: 0 }}/>
    <span>{uiAttribute("技术细节")}</span>
  </button>
}

function DiagnosticDetails({ check, id, open }: {
  check: DiagnosticCheck
  id: string
  open: boolean
}): React.JSX.Element {
  return <div id={id} className="ln-native-source diagnostics-details" hidden={!open}>
    <dl>
      <div><dt><UiText zh={"状态代码"} /></dt><dd><code>{check.code}</code></dd></div>
      {check.facts.map((fact, index) => <div key={index}><dt>{fact.key}</dt><dd><code>{fact.value}</code></dd></div>)}
      <div><dt><UiText zh={"检查时间"} /></dt><dd><code>{formatTimestamp(check.observedAt)}</code></dd></div>
    </dl>
    <p><strong><UiText zh={"检查详情："} /></strong>{check.detail}{check.stale ? uiAttribute("（上次检查结果）") : ''}</p>
  </div>
}

function DiagnosticStatusIcon({ status }: { status: DiagnosticStatus }): React.JSX.Element {
  const props = {
    width: 18,
    height: 18,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className: 'ln-diag-status-icon',
    'data-status': status,
    'aria-hidden': true
  }
  if (status === 'ok') {
    return <svg {...props}><circle cx="12" cy="12" r="9" /><path d="m8 12 2.7 2.7L16.5 9" /></svg>
  }
  if (status === 'attention') {
    return <svg {...props}><path d="M10.3 4.2 2.8 17.1A2 2 0 0 0 4.5 20h15a2 2 0 0 0 1.7-2.9L13.7 4.2a2 2 0 0 0-3.4 0Z" /><path d="M12 9v4" /><path d="M12 17h.01" /></svg>
  }
  return <svg {...props}><circle cx="12" cy="12" r="9" /><path d="M9.8 9a2.4 2.4 0 0 1 4.65.8c0 1.8-2.45 2.05-2.45 3.7" /><path d="M12 17h.01" /></svg>
}

export function diagnosticActionForCheck(check: DiagnosticCheck): DiagnosticAction | null {
  if (check.id === 'legacy-skill-entries' && check.status === 'attention') return { kind: 'cleanup_legacy_skill', label:uiAttribute("清理旧入口") }
  if (check.id === 'mcp-config' && check.code === 'mcp_config_permissions_too_broad') return { kind: 'repair_mcp', label:uiAttribute("修复权限") }
  if (check.id === 'mcp-config' && check.status === 'attention') return { kind: 'open_mcp', label:uiAttribute("前往 MCP 设置") }
  if (check.subjectKind === 'runtime' && check.subjectId && check.status === 'attention') return { kind: 'open_runtime', label:uiAttribute("前往 AI 引擎"), runtimeKind: check.subjectId as AdapterKind }
  if (check.subjectKind === 'runtime' && check.subjectId && check.status === 'unknown') return { kind: 'retry_runtime', label:uiAttribute("重新检测"), runtimeKind: check.subjectId as AdapterKind }
  if ((check.id === 'database' || check.id === 'data-directory') && check.status !== 'ok') return { kind: 'export', label:uiAttribute("导出诊断包") }
  if (check.status === 'attention') return { kind: 'export', label:uiAttribute("导出诊断包") }
  return null
}

function resultActionForCheck(check: DiagnosticCheck): DiagnosticAction | null {
  if (check.id === 'legacy-skill-entries' || check.id === 'recent-errors') return null
  return check.status === 'ok' ? null : diagnosticActionForCheck(check)
}

export function diagnosticChecksForFilter(
  checks: DiagnosticCheck[],
  filter: DiagnosticFilter
): DiagnosticCheck[] {
  return checks.filter((check) => filter === 'all' || check.status === filter)
}

export function diagnosticIssueCopy(check: DiagnosticCheck): { title: string; reason: string; impact: string } {
  if (check.id === 'legacy-skill-entries') return {
    title:uiAttribute("有旧技能入口可清理"),
    reason:uiAttribute("这些入口来自旧版 LOOM"),
    impact:uiAttribute("正在使用或来源不明的入口会保留")
  }
  if (check.id === 'mcp-config' && check.code === 'mcp_config_permissions_too_broad') return {
    title:uiAttribute("MCP 配置的访问权限过宽"),
    reason:uiAttribute("其他用户也可能读到配置文件"),
    impact:uiAttribute("修复只会收紧权限，不会改动配置")
  }
  if (check.id === 'mcp-config') return {
    title:uiAttribute("无法读取 MCP 配置"),
    reason:uiAttribute("新任务可能无法使用 MCP"),
    impact:uiAttribute("进行中的任务仍沿用原配置")
  }
  if (check.id === 'database') return {
    title:uiAttribute("数据库需要检查"),
    reason: check.code === 'database_integrity_issue' ?uiAttribute("数据库未通过完整性检查") :uiAttribute("暂时无法确认数据库是否完整"),
    impact:uiAttribute("请先导出诊断包")
  }
  if (check.subjectKind === 'runtime') return {
    title: uiAttribute("{0} 当前不可用", String(check.label)),
    reason: runtimeReason(check.code),
    impact: uiAttribute("{0} 位助手正在使用这个引擎，新任务可能无法启动", String(factValue(check, 'usedByMemberCount') ?? uiAttribute('至少一')))
  }
  return {
    title: uiAttribute("{0} 需要处理", String(check.label)),
    reason: diagnosticCheckDetail(check),
    impact:uiAttribute("展开“技术细节”查看原因")
  }
}

export function diagnosticCheckDetail(check: DiagnosticCheck): string {
  if (check.subjectKind === 'legacy_runtime_environment') return check.status === 'ok'
    ? uiAttribute('已保留 {0} 个旧变量，随时可以查看', String(factValue(check, 'variableCount') ?? '0'))
    : uiAttribute('已停用 {0} 个旧变量，请把还要用的复制到对应助手的配置中并保存', String(factValue(check, 'variableCount') ?? '0'))
  if (check.id === 'core' && check.status !== 'ok') return uiAttribute(STATUS_META[check.status].label)
  if (check.id === 'core') return uiAttribute("服务 {0} 运行正常", String(factValue(check, 'version') ?? '')).replace('  ', ' ')
  if (check.code === 'data_directory_low_space') return uiAttribute("可用空间不足 10%，请清理磁盘")
  if (check.id === 'data-directory') return check.status === 'ok' ?uiAttribute("可正常读写") : check.status === 'attention' ?uiAttribute("无法写入数据目录") :uiAttribute("暂时无法确认")
  if (check.code === 'runtime_not_in_use') return uiAttribute("暂未使用")
  if (check.id === 'recent-errors') {
    if (check.status === 'unknown') return uiAttribute('暂时无法读取错误日志')
    return check.status === 'ok' ? uiAttribute('最近没有崩溃或致命错误') : uiAttribute('查看上方的错误日志')
  }
  if (check.subjectKind === 'runtime') {
    const version = factValue(check, 'reportedVersion')?.trim()
    const diagnostic = factValue(check, 'diagnosticCode')
    let reason = ''
    if (check.status === 'attention') reason = runtimeReason(check.code)
    else if (check.code === 'runtime_bundled_ready') reason = uiAttribute('内置引擎已就绪')
    else if (check.stale) reason = uiAttribute('检测失败，仍显示上次结果')
    else if (check.status === 'unknown') {
      if (diagnostic === 'runtime_authentication_required') reason = runtimeReason(diagnostic)
      else if (diagnostic?.includes('timed_out')) reason = uiAttribute('检测超时，请重新检测')
      else if (diagnostic) reason = uiAttribute('检测未通过，请查看技术细节')
      else if (check.code === 'runtime_verification_deferred') reason = uiAttribute('首次使用时会检查登录状态')
      else if (!version) reason = uiAttribute('检测尚未完成，可重新检测')
    }
    return [reason, version && uiAttribute('版本 {0}', version)].filter(Boolean).join(' · ') || uiAttribute('可用')
  }
  if (check.id === 'legacy-skill-entries') {
    if (check.status === 'ok') return uiAttribute("已清理旧技能入口")
    const count = factValue(check, 'entryCount')
    return count ? uiAttribute("发现 {0} 个旧技能入口", count) : uiAttribute("暂时无法确认")
  }
  if (check.id === 'mcp-config') return check.code === 'mcp_config_not_initialized' ?uiAttribute("尚未配置 MCP") : check.status === 'ok' ? uiAttribute("已配置 {0} 个服务", String(factValue(check, 'serverCount') ?? '0')) : uiAttribute(STATUS_META[check.status].label)
  if (check.id === 'database') return check.status === 'ok' ?uiAttribute("数据库完整性检查通过") : uiAttribute(STATUS_META[check.status].label)
  if (check.id === 'git') return check.status === 'ok' ? factValue(check, 'version') ?? uiAttribute('可用') : uiAttribute(STATUS_META[check.status].label)
  return check.detail
}

function runtimeReason(code: string): string {
  if (code === 'runtime_authentication_required') return uiAttribute("验证失败，请检查登录状态或密钥")
  if (code === 'runtime_missing') return uiAttribute("找不到所选的 AI 引擎")
  if (code === 'runtime_incompatible') return uiAttribute("暂不支持已安装的版本")
  if (code === 'runtime_path_missing') return uiAttribute("在指定路径找不到引擎程序")
  if (code === 'runtime_disabled') return uiAttribute("仍有助手在用这个已停用的引擎")
  return uiAttribute("这个引擎暂时无法启动新任务")
}

function groupLabel(group: DiagnosticGroup): string {
  if (group === 'local_dependencies') return uiAttribute("本机环境")
  if (group === 'managed_content') return uiAttribute("扩展与配置")
  return uiAttribute("AI 引擎")
}

function factValue(check: DiagnosticCheck, key: string): string | null {
  return check.facts.find((fact) => fact.key === key)?.value ?? null
}

function summaryLabel(ok: number, attention: number, unknown: number): string {
  return uiAttribute('{0} 项正常，{1} 项需要处理，{2} 项暂时无法确认', ok, attention, unknown)
}

function summarySentence(report: DiagnosticsReport): string {
  const { ok, attention, unknown } = report.summary
  return uiAttribute("{0} 项正常，{1} 项需要处理，{2} 项暂时无法确认。", String(ok), String(attention), String(unknown))
}

function formatTimestamp(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(getInterfaceLanguage() === 'en' ? 'en-US' : 'zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).format(date)
}

async function readReport(client: ThreadClient): Promise<DiagnosticsReport> {
  const report = await client.request<DiagnosticsReport>('diagnostics.check')
  if (report.schemaVersion !== 1) throw new Error(uiAttribute('无法读取这个版本的诊断报告'))
  // Older hosts still send every adapter. Keep counts and filters consistent.
  const checks = report.checks.filter(includedCheck)
  if (checks.length === report.checks.length) return report
  const summary = { ok: 0, attention: 0, unknown: 0 }
  for (const check of checks) summary[check.status]++
  return { ...report, checks, summary }
}

async function waitForRuntimeResult(checkId: string, client: ThreadClient): Promise<DiagnosticsReport> {
  let latest = await readReport(client)
  for (let attempt = 0; attempt < 24; attempt += 1) {
    const check = latest.checks.find((candidate) => candidate.id === checkId)
    if (!check || check.code !== 'runtime_check_incomplete') return latest
    await new Promise((resolve) => window.setTimeout(resolve, 500))
    latest = await readReport(client)
  }
  return latest
}

function assertApplied(result: StoredCommandResult): void {
  if (result.status === 'applied') return
  throw new Error(result.code || uiAttribute('LOOM 拒绝了这次操作'))
}

function errorMessage(error: unknown): string {
  return readErrorMessage(error)
}
