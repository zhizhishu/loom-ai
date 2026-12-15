import { useCallback, useEffect, useMemo, useState } from 'react'
import type { McpExecutionLocation } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { createMcpPort, mcpLocationLabel, type McpConnectionRead, type McpConnectionsRead, type McpFieldEntry, type McpPort, type McpProbeRead, type McpWriteOutcome } from './mcp-service'
import { ChoiceMenu, FormMessage, SurfaceDialog } from './Controls'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { Icon, IconButton } from './icons'
import { uiAttribute, useUiText } from '../interface-language'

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
  const check = async () => {
    if (disabled || result === 'pending') return
    const pending: Attempt = { port, result: 'pending' }
    setAttempt(pending)
    let next: McpProbeRead | 'failed'
    try {
      next = await port.probe({ serverId, expectedConfigDigest: configDigest })
    } catch {
      next = 'failed'
    }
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
      {report && <><span className="ln-status-pill">{t(report.messageKey)}</span>{' '}
        {report.httpStatus !== undefined ? <small>{t('HTTP {0} · {1} 毫秒', report.httpStatus, report.latencyMs)}</small>
          : report.status === 'unreachable' && <small>{t('{0} 毫秒', report.latencyMs)}</small>}
      </>}
    </span>
    {(report?.status === 'conflict' || report?.status === 'not_found' || report?.status === 'config_unavailable') &&
      <button type="button" className="ln-action" disabled={disabled} onClick={onReload}>{t('重新读取')}</button>}
  </div>
}

export function McpConnections({ client, theme, onChanged, onDirty }: {
  client: ThreadClient; theme: 'day' | 'night'; onChanged(): void; onDirty?(value: boolean): void
}) {
  const t = useUiText()
  const port = useMemo(() => createMcpPort(client), [client])
  const [read, setRead] = useState<McpConnectionsRead | null>(null)
  const [creating, setCreating] = useState(false)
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
  const dirty = creating && Boolean(name || endpoint || args || location || pairs.some(pair => pair.key || pair.value))
  useEffect(() => { onDirty?.(dirty); return () => onDirty?.(false) }, [dirty, onDirty])
  const load = useCallback(async () => {
    const value = await port.read(); setRead(value)
  }, [port])
  useEffect(() => { let mounted = true; void port.read().then(value => { if (mounted) setRead(value) }); return () => { mounted = false } }, [port])
  const clearDraft = () => {
    setName(''); setEndpoint(''); setArgs(''); setPairs([])
    setTransport('http'); setLocation(null); setCreating(false)
  }
  const create = async () => {
    if (busy || read?.status !== 'ready') return
    setBusy(true); setError(''); setNotice('')
    try {
      const fields = transport === 'http'
        ? { transport: 'http' as const, name, url: endpoint, headers: pairs.filter(pair => pair.key || pair.value) }
        : { transport: 'stdio' as const, name, command: endpoint, args: args ? args.split('\n') : [], env: pairs.filter(pair => pair.key || pair.value) }
      const result = await port.create({ ...fields, executionLocation }, read.configDigest)
      const failure = outcomeError(result)
      if (failure) {
        setError(failure)
        if (result.status === 'conflict') { setRisk(null); await load() }
        return
      }
      clearDraft()
      setNotice(t('连接已保存，启用后可在助手的「能力」里勾选'))
      await load(); onChanged()
    } catch (cause) { setError(cause instanceof Error ? cause.message : t('没能保存，你填的内容还在')) }
    finally { setBusy(false) }
  }
  const enable = async (connection: McpConnectionRead, acknowledgeHighRisk = false) => {
    if (busy || read?.status !== 'ready') return
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await port.setEnabled({ serverId: connection.serverId, expectedConfigDigest: read.configDigest, enabled: !connection.enabled, acknowledgeHighRisk })
      const failure = outcomeError(result)
      if (failure) {
        setError(failure)
        if (result.status === 'conflict') { setRisk(null); await load() }
        return
      }
      setRisk(null); await load(); onChanged()
      setNotice(connection.enabled ? t('已停用，正在进行的操作可能还会继续') : t('已启用，可在助手的「能力」里勾选'))
    } catch (cause) { setError(cause instanceof Error ? cause.message : t('没能更新连接状态')) }
    finally { setBusy(false) }
  }
  return <section className="ln-mcp-connections" aria-label={t('MCP 连接管理')}>
    <div className="ln-panel-title">
      <div><h3>{t('MCP 连接')}</h3><small>{t('LOOM 保管连接和密钥，保存后浏览器不再显示密钥原文')}</small></div>
      {read?.status === 'ready' && read.connections.length > 0 && !creating &&
        <button type="button" className="ln-action" disabled={busy || read.permissionIssue || Boolean(read.fileIssue)}
          onClick={() => { setCreating(true); setError(''); setNotice('') }}><Icon name="plus" size={14}/>{t('添加 MCP')}</button>}
    </div>
    {error && <FormMessage error>{error}</FormMessage>}{notice && <FormMessage>{notice}</FormMessage>}
    {!read ? <p className="ln-inspector-empty">{t('正在读取连接…')}</p> : read.status === 'error' ? <><FormMessage error>{read.message}</FormMessage><button type="button" className="ln-action" onClick={() => { void load() }}>{t('重新读取')}</button></> : <>
      {read.fileIssue && <FormMessage error>{read.fileIssue.message}</FormMessage>}
      {read.permissionIssue && <FormMessage error>{t('请在运行 LOOM 的电脑上检查 mcp.json 的访问权限')}</FormMessage>}
      {creating && <form className="ln-native-create" onSubmit={event => { event.preventDefault(); void create() }}>
        <label className="ln-field"><span>{t('连接名称')}</span><input value={name} onChange={event => setName(event.target.value)} disabled={busy} maxLength={64} autoComplete="off" aria-label={t('MCP 连接名称')} placeholder={t('例如：design-tools')}/></label>
        <label className="ln-field"><span>{t('连接方式')}</span><ChoiceMenu theme={theme} label={t('MCP 连接方式')} value={transport} disabled={busy} choices={[{ value:'http',label:t('HTTP 服务'),description:t('用服务地址连接') },{ value:'stdio',label:t('命令行程序'),description:t('用命令启动服务') }]} onChange={value => { if (value !== transport) { setTransport(value as 'http' | 'stdio'); setEndpoint(''); setArgs(''); setPairs([]) } }}/></label>
        <McpLocationField theme={theme} value={executionLocation} onChange={setLocation} disabled={busy}/>
        <label className="ln-field"><span>{transport === 'http' ? t('服务地址') : t('程序路径或命令')}</span><input value={endpoint} onChange={event => setEndpoint(event.target.value)} disabled={busy} autoComplete="off" spellCheck={false} aria-label={t('MCP 连接地址')} placeholder={transport === 'http' ? 'https://example.com/mcp' : t('例如：npx 或程序的绝对路径')}/></label>
        {transport === 'stdio' && <label className="ln-field"><span>{t('启动参数')}</span><textarea rows={3} value={args} onChange={event => setArgs(event.target.value)} disabled={busy} spellCheck={false} aria-label={t('MCP 启动参数')} placeholder={t('每行一个参数')}/></label>}
        <div className="ln-panel-title"><h3>{transport === 'http' ? t('请求头 / 访问令牌') : t('环境变量')}</h3><button type="button" className="ln-action" disabled={busy || pairs.length >= 20} onClick={() => setPairs(value => [...value,{ key:'',value:'' }])}>{t('添加一项')}</button></div>
        {pairs.map((pair,index) => <div className="ln-native-key-value" key={index}><input value={pair.key} onChange={event => setPairs(current => current.map((row,i) => i === index ? { ...row,key:event.target.value } : row))} aria-label={t('连接字段 {0} 名称', index + 1)} placeholder={transport === 'http' ? t('例如：Authorization') : t('例如：SERVICE_TOKEN')} disabled={busy} autoComplete="off" spellCheck={false}/><input type="password" value={pair.value} onChange={event => setPairs(current => current.map((row,i) => i === index ? { ...row,value:event.target.value } : row))} aria-label={t('连接字段 {0} 值', index + 1)} disabled={busy} autoComplete="new-password"/><IconButton icon="close" label={t('移除连接字段 {0}', index + 1)} disabled={busy} onClick={() => setPairs(current => current.filter((_,i) => i !== index))}/></div>)}
        <p className="ln-native-help">{t('保存不会启动程序、启用连接或分配给助手。如需 OAuth 登录，请在服务客户端完成。')}</p>
        <footer className="ln-form-actions"><button type="button" className="ln-action" disabled={busy} onClick={() => { clearDraft(); setError('') }}>{t('取消')}</button><button type="submit" className="ln-action is-primary" disabled={busy || !name.trim() || !endpoint.trim()}>{busy ? t('保存中…') : t('保存连接，暂不启用')}</button></footer>
      </form>}
      {!creating && read.connections.length > 0 && <p className="ln-native-help">{t('这里只记录位置偏好，不会自动切换运行设备')}</p>}
      {read.connections.map(connection => <article className="ln-native-resource" key={connection.serverId}
        data-testid="mcp-connection" data-location={connection.executionLocation} data-enabled={connection.enabled}
        data-catalog-id={connection.catalogId ?? undefined}>
        <span className="ln-native-type"><Icon name="globe" size={18}/></span>
        <div className="ln-native-resource-copy">
          <strong>{connection.name}</strong>
          <div className="ln-mcp-badges">
            <span><Icon name={connection.executionLocation === 'host' ? 'globe' : 'computer'} size={13}/>{mcpLocationLabel(connection.executionLocation)}</span>
            {connection.source === 'marketplace' && <span>{t('来自市场')}</span>}
          </div>
          <p>{connection.transport === 'http' ? t('HTTP 服务') : t('命令行程序')} · {connection.enabled ? t('已启用') : t('已停用')} · {t('{0} 位助手', connection.assignedAgentIds.length)}</p>
          <small>{connection.authentication.credential === 'none' ? t('未设置密钥') : t('密钥由主机保管')}{connection.risk.level === 'high' ? t(' · 高风险') : ''}</small>
          {connection.configurationIssues.map((issue,index) => <p className="ln-native-warning" key={index}>{issue.message}</p>)}
          {connection.transport === 'http' && <ProbeAddress key={read.configDigest} port={port}
            serverId={connection.serverId} configDigest={read.configDigest} disabled={busy || read.permissionIssue || Boolean(read.fileIssue)}
            onReload={() => { void load() }}/>}
        </div>
        <button type="button" className="ln-action" disabled={busy || read.permissionIssue || Boolean(read.fileIssue)} onClick={() => { if (!connection.enabled && connection.risk.level === 'high') setRisk(connection); else void enable(connection) }}>{connection.enabled ? t('停用') : t('启用')}</button>
      </article>)}
      {!read.connections.length && !creating && <Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name="globe" size={18}/></EmptyMedia><EmptyTitle>{t('还没有 MCP 连接')}</EmptyTitle><EmptyDescription>{t('从市场安装，或填写服务地址或启动命令。新连接默认停用。')}</EmptyDescription></EmptyHeader><EmptyContent><button type="button" className="ln-action is-primary" disabled={busy || read.permissionIssue || Boolean(read.fileIssue)} onClick={() => { setCreating(true); setError(''); setNotice('') }}>{t('添加 MCP')}</button></EmptyContent></Empty>}
    </>}
    <SurfaceDialog open={risk !== null} title={t('启用高风险连接？')} description={t('启用后仍需单独选择能使用它的助手')} theme={theme} onClose={() => { if (!busy) setRisk(null) }} className="ln-room-dialog"><div className="ln-room-content"><div className="ln-review-card"><h3>{risk?.name}{risk && ' · '}{risk && mcpLocationLabel(risk.executionLocation)}</h3><p>{risk?.transport === 'stdio' ? t('程序可能读取或修改所在设备上的文件') : t('使用时可能向外部服务发送数据，或修改其中的内容')}</p></div>{error && <FormMessage error>{error}</FormMessage>}<div className="ln-form-actions"><button type="button" className="ln-action" disabled={busy} onClick={() => setRisk(null)}>{t('取消')}</button><button type="button" className="ln-action is-primary" disabled={busy || !risk} onClick={() => { if (risk) void enable(risk,true) }}>{t('确认并启用')}</button></div></div></SurfaceDialog>
  </section>
}
