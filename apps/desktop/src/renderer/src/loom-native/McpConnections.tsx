import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { McpExecutionLocation, McpMutationResult } from '@contracts'
import type { ThreadClient } from '../camp-client'
import type { AgentProfile } from './types'
import { readAgents } from './service'
import { createMcpPort, sameMcpMembers, mcpLocationLabel, type McpConnectionRead, type McpConnectionsRead, type McpFieldEntry, type McpPort, type McpProbeRead, type McpWriteOutcome } from './mcp-service'
import { ChoiceMenu, FormMessage, SurfaceDialog, UnsavedNotice } from './Controls'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { Icon, IconButton } from './icons'
import { uiAttribute, useUiText } from '../interface-language'
import { ExternalMcpSettingsCard } from './ExternalMcpSettingsCard'
import './plugin-marketplace.css'
import { settingsPortKey } from './settings-navigation'
import './room-dialog.css'
import './mcp-connections.css'

export function McpLocationField({ value, theme, onChange, disabled, testId }: {
  value: McpExecutionLocation; theme: 'day' | 'night'; disabled: boolean
  onChange(location: McpExecutionLocation): void; testId?: string
}) {
  const t = useUiText()
  return <div className="ln-field">
    <span>{t('运行位置')} <small>{t('必填')}</small></span>
    <ChoiceMenu label={t('运行位置')} value={value} theme={theme} disabled={disabled} testId={testId}
      choices={[
        { value: 'host', label: mcpLocationLabel('host'), icon: <Icon name="globe" size={16}/> },
        { value: 'node', label: mcpLocationLabel('node'), icon: <Icon name="computer" size={16}/> }
      ]}
      onChange={next => { if (next === 'host' || next === 'node') onChange(next) }}/>
    <small>{t('这里只记录位置偏好，不会自动切换运行设备')}</small>
  </div>
}

function outcomeError(value: McpWriteOutcome): string | null {
  if (value.status === 'applied') return null
  if (value.status === 'conflict') return uiAttribute('连接列表已更新，你填的内容还在。请核对后重试。')
  if (value.status === 'risk_acknowledgement_required') return uiAttribute('启用前请先确认连接风险')
  return value.issues.map(issue => issue.message).join('；') || uiAttribute('连接未保存，请检查填写的内容')
}

function ProbeAddress({ port, serverId, configDigest, disabled, onReload }: {
  port: McpPort; serverId: string; configDigest: string; disabled: boolean; onReload(): void
}) {
  const t = useUiText()
  type Attempt = { port: McpPort; result: 'pending' | 'failed' | McpProbeRead }
  const [attempt, setAttempt] = useState<Attempt | null>(null)
  const result = attempt?.port === port ? attempt.result : null
  const probing = useRef(false)
  const check = async () => {
    if (disabled || probing.current || result === 'pending') return
    probing.current = true
    const pending: Attempt = { port, result: 'pending' }
    setAttempt(pending)
    let next: McpProbeRead | 'failed'
    try {
      next = await port.probe({ serverId, expectedConfigDigest: configDigest })
    } catch {
      next = 'failed'
    } finally { probing.current = false }
    // The row is keyed by saved revision. A replaced client/attempt must not
    // display a late result either, even if the new host has an identical file.
    setAttempt(current => current === pending ? { port, result: next } : current)
  }
  const report = typeof result === 'object' ? result : null
  return <div className="ln-mcp-probe">
    <button type="button" className="ln-action" disabled={disabled || result === 'pending'} onClick={() => { void check() }}
      title={t('只检查地址是否支持 MCP，不发送密钥，也不调用工具')}>{result === 'pending' ? t('正在检测地址…') : t('检测地址')}</button>{' '}
    <span role="status">
      {result === 'failed' && <span className="ln-native-warning">{t('暂时没收到检测结果')}</span>}
      {report && <><span className="ln-mcp-probe-result">{t(report.messageKey)}</span>{' '}
        {report.httpStatus !== undefined ? <small>{t('HTTP {0} · {1} 毫秒', report.httpStatus, report.latencyMs)}</small>
          : report.status === 'unreachable' && <small>{t('{0} 毫秒', report.latencyMs)}</small>}
      </>}
    </span>
    {(report?.status === 'conflict' || report?.status === 'not_found' || report?.status === 'config_unavailable') &&
      <button type="button" className="ln-action" disabled={disabled} onClick={onReload}>{t('重新读取')}</button>}
  </div>
}

type SavedAction = { mode: 'edit' | 'delete'; row: McpConnectionRead; digest: string; client: ThreadClient }

function SavedConnectionDialog({ action, theme, onClose, onReload, onSaved, onDirty, canManage }: {
  canManage: boolean
  action: SavedAction; theme: 'day' | 'night'; onClose(): void; onReload(): Promise<void>
  onSaved(message: string): void; onDirty(value: boolean): void
}) {
  const t = useUiText()
  const { row, mode, client, digest } = action
  const edit = mode === 'edit'
  const [definition, setDefinition] = useState(row.definitionJson)
  const [location, setLocation] = useState(row.executionLocation)
  const [busy, setBusy] = useState(false)
  const writing = useRef(false)
  const [stale, setStale] = useState(false)
  const [error, setError] = useState('')
  const [discard, setDiscard] = useState(false)
  const dirty = edit && (definition !== row.definitionJson || location !== row.executionLocation)
  useEffect(() => { onDirty(dirty); return () => onDirty(false) }, [dirty, onDirty])
  const close = () => { if (!busy) { if (dirty) setDiscard(true); else onClose() } }
  const save = async () => {
    if (!canManage || writing.current || busy || stale) return
    setError('')
    if (edit) {
      try { JSON.parse(definition) } catch { setError(t('连接配置不是有效的 JSON，请检查括号和引号。')); return }
    }
    writing.current = true
    setBusy(true)
    try {
      const identity = { serverId: row.serverId, expectedConfigDigest: digest }
      const result = edit
        ? await client.request<McpMutationResult>('mcp.servers.update', { ...identity, executionLocation: location, definitionJson: definition })
        : await client.request<McpMutationResult>('mcp.servers.delete', identity)
      if (result?.status === 'conflict') {
        setStale(true); setError(t('连接列表已变更。请关闭窗口，重新打开这条连接后再操作。')); await onReload(); return
      }
      if (result?.status !== 'ok') {
        setError(result?.status === 'invalid' && result.issues.length ? result.issues.map(issue => issue.message).join('；') : t('未能更改连接，请重新读取后再试。'))
        return
      }
      onSaved(edit ? t('连接已更新') : t('连接已删除'))
    } catch { setError(t('无法确认结果，请重新读取连接列表。')) }
    finally { writing.current = false; setBusy(false) }
  }
  return <SurfaceDialog open title={edit ? t('编辑 MCP 连接') : t('删除 MCP 连接？')}
    description={row.name} theme={theme} onClose={close} className="ln-room-dialog ln-settings-dialog">
    <div className="ln-room-content">
      {edit ? <>
        <McpLocationField value={location} theme={theme} disabled={busy || stale} onChange={setLocation}/>
        <label className="ln-field"><span>{t('连接配置（JSON）')}</span>
          <textarea rows={8} value={definition} disabled={busy || stale} autoComplete="off" spellCheck={false}
            onChange={event => setDefinition(event.target.value)}/>
          <small>{t('星号表示保留原位置的密钥。更改地址、命令或运行位置前，请确认新目标可信。')}</small>
        </label>
      </> : <p>{t('删除后，已分配的 {0} 位助手将无法再使用这条连接。', row.assignedAgentIds.length)}</p>}
      {error && <FormMessage error>{error}</FormMessage>}
      <footer className="ln-form-actions"><button type="button" className="ln-action" disabled={busy} onClick={close}>{t('取消')}</button>
        <button type="button" className={edit ? 'ln-action is-primary' : 'ln-action is-danger'} disabled={!canManage || busy || stale || (edit && !dirty)} onClick={() => { void save() }}>
          {busy ? t('处理中…') : edit ? t('保存') : t('确认删除')}
        </button></footer>
    </div>
    {discard && <UnsavedNotice theme={theme} onKeep={() => setDiscard(false)} onDiscard={onClose}/>}
  </SurfaceDialog>
}

type MemberTarget = { row: McpConnectionRead; digest: string; opener: HTMLButtonElement }

/** Only an explicit assignment edit reads the roster. A missing profile is not permission to remove it. */
function McpMemberDialog({ target, client, theme, port, onDirty, onClose, onResult }: {
  target: MemberTarget; client: ThreadClient; theme: 'day' | 'night'; port: McpPort
  onDirty(value: boolean): void; onClose(): void; onResult(confirmed: boolean, message: string): void
}) {
  const t = useUiText()
  const { row, digest } = target
  const [agents, setAgents] = useState<AgentProfile[] | null>(null)
  const [selected, setSelected] = useState(() => new Set(row.assignedAgentIds))
  const [reviewing, setReviewing] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const writing = useRef(false)
  const current = useRef(true)
  const dirty = !sameMcpMembers(row.assignedAgentIds, [...selected])
  useEffect(() => { onDirty(dirty || busy); return () => onDirty(false) }, [dirty, busy, onDirty])
  useEffect(() => {
    let active = true
    current.current = true
    void readAgents(client).then(items => {
      if (!active) return
      if (items.some(a => !a || typeof a.agentId !== 'string' || !a.agentId || a.agentId !== a.agentId.trim() || typeof a.displayName !== 'string')
        || new Set(items.map(a => a.agentId)).size !== items.length) throw new Error('invalid_roster')
      setAgents(items.filter(a => !a.removedAt && a.presence !== 'removed'))
    }).catch(() => { if (active) setError(t('队员名单读取结果不可用，请重试。')) })
    return () => { active = false; current.current = false }
  }, [client])
  const known = new Set(agents?.map(agent => agent.agentId))
  const missing = row.assignedAgentIds.filter(id => !known.has(id))
  const enables = selected.size > 0
  const highRisk = enables && row.risk.level === 'high'
  const blocked = busy || !agents || !dirty || (!row.enabled && missing.some(id => selected.has(id)))
  const revise = useRef<HTMLButtonElement>(null)
  const review = useRef<HTMLButtonElement>(null)
  const reviewed = useRef(false)
  useEffect(() => {
    if (reviewing) revise.current?.focus()
    else if (reviewed.current) review.current?.focus()
    reviewed.current = reviewing
  }, [reviewing])
  const close = () => {
    if (writing.current) return
    if (reviewing) setReviewing(false)
    else if (dirty) setDiscard(true)
    else onClose()
  }
  const save = async () => {
    if (!reviewing || blocked || writing.current || !current.current) return
    writing.current = true
    setBusy(true); setError('')
    try {
      const result = await port.setMembers({ serverId: row.serverId, expectedConfigDigest: digest,
        agentIds: [...selected], acknowledgeHighRisk: highRisk })
      if (!current.current) return
      if (result.status === 'applied') onResult(true, t('已更新助手分配'))
      else if (result.status === 'conflict') onResult(false, t('连接已变更，未覆盖其他修改。请重新选择助手。'))
      else { setReviewing(false); setError(outcomeError(result) ?? '') }
    } catch {
      if (current.current) onResult(false, t('无法确认是否已保存，请刷新连接列表再试。'))
    } finally { writing.current = false; setBusy(false) }
  }
  return <SurfaceDialog open theme={theme} className="ln-room-dialog ln-settings-dialog" title={t('分配助手')} description={row.name}
    onClose={close} onCloseAutoFocus={event => {
      if (target.opener.isConnected) { event.preventDefault(); target.opener.focus({ preventScroll: true }) }
    }}>
    <div className="ln-room-content" data-mcp-members="" data-testid="mcp-members">
      {error && <FormMessage error>{error}</FormMessage>}
      {!agents && !error && <p role="status">{t('正在读取…')}</p>}
      {agents && <>
        {missing.length > 0 && <p className="ln-native-warning">{t('部分已分配助手不在当前名单中。未取消的分配将保留，重新启用前请先核对。')}</p>}
        {!agents.length && !missing.length && <p>{t('当前没有可分配的助手')}</p>}
        <div role="group" aria-label={t('分配助手')}>
          {[...agents.map(a => ({ id: a.agentId, name: a.displayName })), ...missing.map(id => ({ id, name: t('不在当前名单中') }))]
            .map(({ id, name }) => <label key={id} className="ln-room-person">
              <input type="checkbox" checked={selected.has(id)} disabled={busy || reviewing}
                onChange={event => {
                  const next = new Set(selected)
                  if (event.target.checked) next.add(id); else next.delete(id)
                  setSelected(next); setError('')
                }}/>
              <span><strong>{name}</strong><small>{id}</small></span>
            </label>)}
        </div>
        <div className="ln-review-card" role="status">
          <p>{enables ? t('保存后启用连接，分配给 {0} 位助手。', selected.size) : t('清空分配将同时停用这条连接。')}</p>
          {highRisk && <p>{row.transport === 'stdio' ? t('程序可能读取或修改所在设备上的文件') : t('使用时可能向外部服务发送数据，或修改其中的内容')}</p>}
        </div>
      </>}
      <footer className="ln-form-actions">
        <button type="button" ref={revise} className="ln-action" disabled={busy} onClick={close}>{reviewing ? t('返回修改') : t('取消')}</button>
        {reviewing ? <button key="apply" type="button" className={highRisk || !enables ? 'ln-action is-danger' : 'ln-action is-primary'}
          disabled={blocked} onClick={() => { void save() }}>{busy ? t('处理中…') : !enables ? t('确认并停用') : highRisk ? t('确认风险并分配') : t('确认分配')}</button>
          : <button key="review" ref={review} type="button" className="ln-action is-primary" disabled={blocked}
            onClick={() => setReviewing(true)}>{t('核对分配')}</button>}
      </footer>
    </div>
    {discard && <UnsavedNotice theme={theme} onKeep={() => setDiscard(false)} onDiscard={onClose}/>}
  </SurfaceDialog>
}

type McpConnectionsProps = {
  client: ThreadClient; theme: 'day' | 'night'; onChanged(): void; onDirty?(value: boolean): void; canProbe?: boolean; canAssign?: boolean; canManage?: boolean
  renderToolbar?(create: (() => void) | null): ReactNode
}

export function McpConnections(props: McpConnectionsProps) {
  return <McpConnectionsEditor key={settingsPortKey(props.client)} {...props}/>
}

function McpConnectionsEditor({ client, theme, onChanged, onDirty, canProbe, canAssign, canManage = false, renderToolbar }: McpConnectionsProps) {
  const t = useUiText()
  const port = useMemo(() => createMcpPort(client), [client])
  const [read, setRead] = useState<McpConnectionsRead | null>(null)
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [savedAction, setSavedAction] = useState<SavedAction | null>(null)
  const [editDirty, setEditDirty] = useState(false)
  const [reading, setReading] = useState(true)
  const [discardCreate, setDiscardCreate] = useState(false)
  const readTicket = useRef(0)
  const writing = useRef(false)
  const [name, setName] = useState('')
  const [transport, setTransport] = useState<'stdio' | 'http'>('http')
  const [location, setLocation] = useState<McpExecutionLocation | null>(null)
  const executionLocation = location ?? (transport === 'http' ? 'host' : 'node')
  const [endpoint, setEndpoint] = useState('')
  const [args, setArgs] = useState('')
  const [pairs, setPairs] = useState<McpFieldEntry[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [risk, setRisk] = useState<McpConnectionRead | null>(null)
  const [memberTarget, setMemberTarget] = useState<MemberTarget | null>(null)
  useEffect(() => {
    if (!canManage) setRisk(null)
    if (!canManage || canAssign !== true) setMemberTarget(null)
  }, [canAssign, canManage])
  const draftDirty = creating && Boolean(name || endpoint || args || location || transport !== 'http' || pairs.some(pair => pair.key || pair.value))
  const dirty = draftDirty || editDirty || busy
  useEffect(() => { onDirty?.(dirty); return () => onDirty?.(false) }, [dirty, onDirty])
  const load = useCallback(async () => {
    const ticket = ++readTicket.current
    setReading(true)
    setRisk(null); setMemberTarget(null)
    const value = await port.read()
    if (ticket !== readTicket.current) return false
    setRead(value); setReading(false)
    return true
  }, [port])
  useEffect(() => { setRead(null); void load(); return () => { ++readTicket.current } }, [load])
  const clearDraft = () => {
    setName(''); setEndpoint(''); setArgs(''); setPairs([])
    setTransport('http'); setLocation(null); setCreating(false)
  }
  const create = async () => {
    if (!canManage || writing.current || busy || reading || read?.status !== 'ready' || read.permissionIssue || read.fileIssue) return
    writing.current = true
    const revision = readTicket.current
    setBusy(true); setError(''); setNotice('')
    try {
      const fields = transport === 'http'
        ? { transport: 'http' as const, name, url: endpoint, headers: pairs.filter(pair => pair.key || pair.value) }
        : { transport: 'stdio' as const, name, command: endpoint, args: args ? args.split('\n') : [], env: pairs.filter(pair => pair.key || pair.value) }
      const result = await port.create({ ...fields, executionLocation }, read.configDigest)
      if (revision !== readTicket.current) return
      const failure = outcomeError(result)
      if (failure) {
        setError(failure)
        if (result.status === 'conflict') { setRisk(null); await load() }
        return
      }
      clearDraft()
      setNotice(t('连接已保存，启用后可在助手的「能力」里勾选'))
      if (await load()) onChanged()
    } catch (cause) { setError(cause instanceof Error ? cause.message : t('没能保存，你填的内容还在')) }
    finally { writing.current = false; setBusy(false) }
  }
  const enable = async (connection: McpConnectionRead, acknowledgeHighRisk = false) => {
    if (!canManage || writing.current || busy || reading || read?.status !== 'ready' || read.permissionIssue || read.fileIssue) return
    writing.current = true
    const revision = readTicket.current
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await port.setEnabled({ serverId: connection.serverId, expectedConfigDigest: read.configDigest, enabled: !connection.enabled, acknowledgeHighRisk })
      if (revision !== readTicket.current) return
      const failure = outcomeError(result)
      if (failure) {
        setError(failure)
        if (result.status === 'conflict') { setRisk(null); await load() }
        return
      }
      if (!await load()) return
      onChanged()
      setNotice(connection.enabled ? t('已停用，正在进行的操作可能还会继续') : t('已启用，可在助手的「能力」里勾选'))
    } catch (cause) { setError(cause instanceof Error ? cause.message : t('没能更新连接状态')) }
    finally { writing.current = false; setBusy(false) }
  }
  const term = query.trim().toLocaleLowerCase()
  const readyRead = read?.status === 'ready' ? read : null
  const connections = readyRead?.connections ?? []
  const enabledCount = connections.filter(row => row.enabled).length
  const hostCount = connections.filter(row => row.executionLocation === 'host').length
  const nodeCount = connections.filter(row => row.executionLocation === 'node').length
  const issueCount = connections.reduce((total, row) => total + row.configurationIssues.length, 0)
    + (readyRead?.fileIssue ? 1 : 0) + (readyRead?.permissionIssue ? 1 : 0)
  const visibleRows = readyRead ? connections.filter(row => !term || row.name.toLocaleLowerCase().includes(term)) : []
  const probeAllowed = canProbe === true && !!readyRead?.configDigest.trim() && !reading && !busy
    && !readyRead.permissionIssue && !readyRead.fileIssue
  const startCreate = () => { setCreating(true); setError(''); setNotice('') }
  const canCreate = canManage && !creating && !busy && !reading && !!readyRead && !readyRead.permissionIssue && !readyRead.fileIssue
  const panel = <section className="ln-mcp-connections" aria-label={t('MCP 连接管理')}>
    <div className="ln-panel-title">
      <div data-testid="mcp-connection-summary"
        data-enabled-count={enabledCount} data-disabled-count={connections.length - enabledCount}
        data-host-count={hostCount} data-node-count={nodeCount} data-issue-count={issueCount}>
        <h3>{t('MCP 连接')}</h3>
        {readyRead && <small>{t('已启用')} {enabledCount} · {t('已停用')} {connections.length - enabledCount}
          {!canManage && <> · {t('只读')}</>}
          {issueCount > 0 && <> · {t('问题数')} {issueCount}</>}
        </small>}
      </div>
      <button type="button" className="ln-action" disabled={reading || busy} onClick={() => { setError(''); setNotice(''); void load() }}>{reading ? t('正在读取连接…') : t('重新读取')}</button>
      {!renderToolbar && canManage && read?.status === 'ready' && read.connections.length > 0 && !creating &&
        <button type="button" className="ln-action" disabled={!canCreate} onClick={startCreate}><Icon name="plus" size={14}/>{t('添加 MCP')}</button>}
    </div>
    {error && <FormMessage error>{error}</FormMessage>}{notice && <FormMessage>{notice}</FormMessage>}
    {!read ? <p className="ln-inspector-empty">{t('正在读取连接…')}</p> : read.status === 'error' ? <FormMessage error><strong>{t('读取失败')}</strong> {read.message}</FormMessage> : <>
      {read.fileIssue && <FormMessage error>{read.fileIssue.message}</FormMessage>}
      {read.permissionIssue && <>
        <FormMessage error>{t('请在运行 LOOM 的电脑上检查 mcp.json 的访问权限')}</FormMessage>
        <p className="ln-native-help">{t('MCP 配置的访问权限过宽。')} {t('新执行可能无法使用外部 MCP；修复只收紧文件权限，不改配置内容。')} {t('请到设置 › 数据与诊断修复权限')}</p>
      </>}
      {creating && <form className="ln-native-create" onSubmit={event => { event.preventDefault(); void create() }}>
        <label className="ln-field"><span>{t('连接名称')}</span><input value={name} onChange={event => setName(event.target.value)} disabled={busy} maxLength={64} autoComplete="off" aria-label={t('MCP 连接名称')} placeholder={t('例如：design-tools')}/></label>
        <label className="ln-field"><span>{t('连接方式')}</span><ChoiceMenu theme={theme} label={t('MCP 连接方式')} value={transport} disabled={busy} choices={[{ value:'http',label:t('HTTP 服务'),description:t('用服务地址连接') },{ value:'stdio',label:t('命令行程序'),description:t('用命令启动服务') }]} onChange={value => { if (value !== transport) { setTransport(value as 'http' | 'stdio'); setEndpoint(''); setArgs(''); setPairs([]) } }}/></label>
        <McpLocationField theme={theme} value={executionLocation} onChange={setLocation} disabled={busy}/>
        <label className="ln-field"><span>{transport === 'http' ? t('服务地址') : t('程序路径或命令')}</span><input value={endpoint} onChange={event => setEndpoint(event.target.value)} disabled={busy} autoComplete="off" spellCheck={false} aria-label={t('MCP 连接地址')} placeholder={transport === 'http' ? 'https://example.com/mcp' : t('例如：npx 或程序的绝对路径')}/></label>
        {transport === 'stdio' && <label className="ln-field"><span>{t('启动参数')}</span><textarea rows={3} value={args} onChange={event => setArgs(event.target.value)} disabled={busy} spellCheck={false} aria-label={t('MCP 启动参数')} placeholder={t('每行一个参数')}/></label>}
        <div className="ln-panel-title"><h3>{transport === 'http' ? t('请求头 / 访问令牌') : t('环境变量')}</h3><button type="button" className="ln-action" disabled={busy || pairs.length >= 20} onClick={() => setPairs(value => [...value,{ key:'',value:'' }])}>{t('添加一项')}</button></div>
        {pairs.map((pair,index) => <div className="ln-native-key-value" key={index}><input value={pair.key} onChange={event => setPairs(current => current.map((row,i) => i === index ? { ...row,key:event.target.value } : row))} aria-label={t('连接字段 {0} 名称', index + 1)} placeholder={transport === 'http' ? t('例如：Authorization') : t('例如：SERVICE_TOKEN')} disabled={busy} autoComplete="off" spellCheck={false}/><input type="password" value={pair.value} onChange={event => setPairs(current => current.map((row,i) => i === index ? { ...row,value:event.target.value } : row))} aria-label={t('连接字段 {0} 值', index + 1)} disabled={busy} autoComplete="new-password"/><IconButton icon="close" label={t('移除连接字段 {0}', index + 1)} disabled={busy} onClick={() => setPairs(current => current.filter((_,i) => i !== index))}/></div>)}
        <p className="ln-native-help">{t('LOOM 保管连接和密钥，保存后浏览器不再显示密钥原文')}<br/>{t('保存不会启动程序、启用连接或分配给助手。如需 OAuth 登录，请在服务客户端完成。')}</p>
        {(!name.trim() || !endpoint.trim()) && <small className="ln-native-help">{t('先填写连接名称和地址或命令。')}</small>}
        <footer className="ln-form-actions"><button type="button" className="ln-action" disabled={busy} onClick={() => { if (draftDirty) setDiscardCreate(true); else { clearDraft(); setError('') } }}>{t('取消')}</button><button type="submit" className="ln-action is-primary" disabled={!canManage || busy || reading || read.permissionIssue || Boolean(read.fileIssue) || !name.trim() || !endpoint.trim()}>{busy ? t('保存中…') : t('保存连接，暂不启用')}</button></footer>
      </form>}
      {(read.connections.length > 3 || query !== '') && <label className="ln-cap-search ln-mcp-search">
        <Icon name="search" size={16}/>
        <span className="ln-sr-only">{t('搜索 MCP 连接')}</span>
        <input type="search" value={query} onChange={event => setQuery(event.target.value)} aria-label={t('搜索 MCP 连接')} placeholder={t('搜索 MCP 连接')}/>
      </label>}
      {!visibleRows.length && !!read.connections.length && <p role="status">{t('没有找到匹配的连接')} <button type="button" className="ln-text-action" onClick={() => setQuery('')}>{t('清除筛选')}</button></p>}
      {!!visibleRows.length && <div className="ln-settings-rows" data-mcp-list="">
        {visibleRows.map(connection => <article key={connection.serverId}
          data-testid="mcp-connection" data-location={connection.executionLocation} data-enabled={connection.enabled}
          data-catalog-id={connection.catalogId ?? undefined}>
          <details className="ln-cap-detail" data-mcp-detail="">
            <summary className="ln-native-resource">
              <span className="ln-native-type"><Icon name={connection.transport === 'http' ? 'globe' : 'computer'} size={18}/></span>
              <span className="ln-native-resource-copy">
                <strong>{connection.name}</strong>
                <small>{connection.transport === 'http' ? t('HTTP 服务') : t('命令行程序')} · {mcpLocationLabel(connection.executionLocation)} · {t('{0} 位助手', connection.assignedAgentIds.length)}</small>
              </span>
              <span>{connection.enabled ? t('已启用') : t('已停用')}</span>
            </summary>
            <div className="ln-native-resource-copy">
              {connection.source === 'marketplace' && <small>{t('来自市场')} · </small>}
              <small>{connection.authentication.credential === 'none' ? t('未设置密钥') : t('密钥由主机保管')}{connection.risk.level === 'high' ? t(' · 高风险') : ''}</small>
              {connection.transport === 'http' && !!connection.serverId?.trim() && probeAllowed && <ProbeAddress key={read.configDigest} port={port}
                serverId={connection.serverId} configDigest={read.configDigest} disabled={busy}
                onReload={() => { void load() }}/>}
            </div>
            {canManage && <div className="ln-mcp-row-actions">
              {canAssign === true && read.permissionIssue === false && !read.fileIssue && !connection.configurationIssues.length &&
                (connection.risk.level === 'standard' || connection.risk.level === 'high') && typeof connection.enabled === 'boolean' &&
                !!read.configDigest.trim() && !!connection.serverId?.trim() &&
                <button type="button" className="ln-action" data-mcp-assign="" disabled={busy || creating || reading}
                  onClick={event => { setError(''); setNotice(''); setMemberTarget({ row: connection, digest: read.configDigest, opener: event.currentTarget }) }}>
                  {t('分配助手')}</button>}
              {(['edit', 'delete'] as const).map(mode => <button key={mode} type="button" className={mode === 'delete' ? 'ln-action is-danger' : 'ln-action'} disabled={busy || creating || reading || read.permissionIssue || Boolean(read.fileIssue)}
                onClick={() => { setError(''); setNotice(''); setSavedAction({ mode, row: connection, client, digest: read.configDigest }) }}>{mode === 'edit' ? t('编辑') : t('删除')}</button>)}
              <button type="button" className="ln-action" disabled={busy || reading || read.permissionIssue || Boolean(read.fileIssue)} onClick={() => { if (!connection.enabled && connection.risk.level === 'high') setRisk(connection); else void enable(connection) }}>{connection.enabled ? t('停用') : t('启用')}</button>
            </div>}
          </details>
          {connection.configurationIssues.map((issue,index) => <p className="ln-native-warning" key={index}>{issue.message}</p>)}
        </article>)}
      </div>}
      {!!read.connections.length && <details className="ln-cap-detail" data-mcp-detail="" data-mcp-info="">
        <summary>{t('外部工具')} · {t('连接与权限')}</summary>
        <p>{t('当前主机')} · {t('云端主机')} {hostCount} · {t('本机与设备')} {nodeCount}</p>
        <p>{t('范围')} · {t('所有者')} · {t('这里只记录位置偏好，不会自动切换运行设备')}</p>
        <p>{t('LOOM 保管连接和密钥，保存后浏览器不再显示密钥原文')}</p>
      </details>}
      {!read.connections.length && !creating && <Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name="globe" size={18}/></EmptyMedia><EmptyTitle>{t('还没有 MCP 连接')}</EmptyTitle>{canManage && <EmptyDescription>{t('从市场安装，或填写服务地址或启动命令。新连接默认停用。')}</EmptyDescription>}</EmptyHeader>{canManage && !renderToolbar && <EmptyContent><button type="button" className="ln-action is-primary" disabled={!canCreate} onClick={startCreate}>{t('添加 MCP')}</button></EmptyContent>}</Empty>}
    </>}
    {discardCreate && <UnsavedNotice theme={theme} onKeep={() => setDiscardCreate(false)} onDiscard={() => { setDiscardCreate(false); clearDraft(); setError('') }}/>}
    {canManage && <details className="ln-cap-detail" data-mcp-detail="" data-mcp-inbound="">
      <summary>{t('外部终端接入')}</summary>
      <ExternalMcpSettingsCard client={client}/>
    </details>}
    {memberTarget && canManage && canAssign === true && memberTarget.digest === readyRead?.configDigest && <McpMemberDialog
      target={memberTarget} port={port} client={client} theme={theme} onDirty={setEditDirty} onClose={() => setMemberTarget(null)}
      onResult={(confirmed, message) => {
        setMemberTarget(null)
        if (confirmed) setNotice(message); else setError(message)
        void load().then(active => { if (active && confirmed) onChanged() })
      }}/>}
    {savedAction?.client === client && <SavedConnectionDialog action={savedAction} canManage={canManage} theme={theme} onDirty={setEditDirty} onReload={async () => { await load() }}
      onClose={() => setSavedAction(null)} onSaved={message => { setSavedAction(null); setNotice(message); void load(); onChanged() }}/>}
    <SurfaceDialog open={canManage && risk !== null} title={t('启用高风险连接？')} description={t('启用后仍需单独选择能使用它的助手')} theme={theme} onClose={() => { if (!busy) setRisk(null) }} className="ln-room-dialog ln-settings-dialog"><div className="ln-room-content"><div className="ln-review-card"><h3>{risk?.name}{risk && ' · '}{risk && mcpLocationLabel(risk.executionLocation)}</h3><p>{risk?.transport === 'stdio' ? t('程序可能读取或修改所在设备上的文件') : t('使用时可能向外部服务发送数据，或修改其中的内容')}</p></div>{error && <FormMessage error>{error}</FormMessage>}<div className="ln-form-actions"><button type="button" className="ln-action" disabled={busy} onClick={() => setRisk(null)}>{t('取消')}</button><button type="button" className="ln-action is-primary" disabled={busy || !risk} onClick={() => { if (risk) void enable(risk,true) }}>{t('确认并启用')}</button></div></div></SurfaceDialog>
  </section>
  return renderToolbar ? <>{renderToolbar(canCreate ? startCreate : null)}{panel}</> : panel
}
