import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ThreadClient } from '../camp-client'
import { createMcpPort, type McpConnectionRead, type McpConnectionsRead, type McpFieldEntry, type McpPort, type McpProbeRead, type McpWriteOutcome } from './mcp-service'
import { ChoiceMenu, FormMessage, SurfaceDialog } from './Controls'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { Icon, IconButton } from './icons'
import { uiAttribute, useUiText } from '../interface-language'

function outcomeError(value: McpWriteOutcome): string | null {
  if (value.status === 'applied') return null
  if (value.status === 'conflict') return uiAttribute('连接配置已经改变，请重新读取后再保存。输入内容仍保留。')
  if (value.status === 'risk_acknowledgement_required') return uiAttribute('这条连接需要确认风险后才能启用。')
  return value.issues.map(issue => issue.message).join('；') || uiAttribute('连接定义未被接受，请检查填写内容。')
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
  return <div>
    <button type="button" className="ln-action" disabled={disabled || result === 'pending'} onClick={() => { void check() }}
      title={t('只检查已保存地址的协议，不发送凭据或调用工具。')}>{result === 'pending' ? t('正在检测地址…') : t('检测地址')}</button>{' '}
    <span role="status">
      {result === 'failed' && <span className="ln-native-warning">{t('未能从主机获取检测结果。')}</span>}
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
  const [endpoint, setEndpoint] = useState('')
  const [args, setArgs] = useState('')
  const [pairs, setPairs] = useState<McpFieldEntry[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [risk, setRisk] = useState<McpConnectionRead | null>(null)
  const dirty = creating && Boolean(name || endpoint || args || pairs.some(pair => pair.key || pair.value))
  useEffect(() => { onDirty?.(dirty); return () => onDirty?.(false) }, [dirty, onDirty])
  const load = useCallback(async () => {
    const value = await port.read(); setRead(value)
  }, [port])
  useEffect(() => { let mounted = true; void port.read().then(value => { if (mounted) setRead(value) }); return () => { mounted = false } }, [port])
  const create = async () => {
    if (busy || read?.status !== 'ready') return
    setBusy(true); setError(''); setNotice('')
    try {
      const fields = transport === 'http'
        ? { transport: 'http' as const, name, url: endpoint, headers: pairs.filter(pair => pair.key || pair.value) }
        : { transport: 'stdio' as const, name, command: endpoint, args: args ? args.split('\n') : [], env: pairs.filter(pair => pair.key || pair.value) }
      const result = await port.create(fields, read.configDigest)
      const failure = outcomeError(result)
      if (failure) { setError(failure); return }
      setName(''); setEndpoint(''); setArgs(''); setPairs([]); setCreating(false)
      setNotice(t('连接已保存，默认停用且未分配。启用后，再到助手的能力页选择。'))
      await load(); onChanged()
    } catch (cause) { setError(cause instanceof Error ? cause.message : t('保存未完成，内容仍保留。')) }
    finally { setBusy(false) }
  }
  const enable = async (connection: McpConnectionRead, acknowledgeHighRisk = false) => {
    if (busy || read?.status !== 'ready') return
    setBusy(true); setError(''); setNotice('')
    try {
      const result = await port.setEnabled({ serverId: connection.serverId, expectedConfigDigest: read.configDigest, enabled: !connection.enabled, acknowledgeHighRisk })
      const failure = outcomeError(result)
      if (failure) { setError(failure); return }
      setRisk(null); await load(); onChanged()
      setNotice(connection.enabled ? t('连接已停用。正在执行的操作以运行时撤权结果为准。') : t('连接已启用。实际连接状态以助手运行时回执为准。'))
    } catch (cause) { setError(cause instanceof Error ? cause.message : t('修改未完成。')) }
    finally { setBusy(false) }
  }
  return <section className="ln-mcp-connections" aria-label={t('MCP 连接管理')}>
    <div className="ln-panel-title"><div><h3>{t('工具连接')}</h3><small>{t('保存在当前主机，不向浏览器回传已保存的密钥。')}</small></div><button type="button" className="ln-action" disabled={busy || creating || read?.status !== 'ready'} onClick={() => { setCreating(true); setError(''); setNotice('') }}><Icon name="plus" size={14}/>{t('添加 MCP')}</button></div>
    {error && <FormMessage error>{error}</FormMessage>}{notice && <FormMessage>{notice}</FormMessage>}
    {!read ? <p className="ln-inspector-empty">{t('正在读取连接…')}</p> : read.status === 'error' ? <><FormMessage error>{read.message}</FormMessage><button type="button" className="ln-action" onClick={() => { void load() }}>{t('重新读取')}</button></> : <>
      {read.fileIssue && <FormMessage error>{read.fileIssue.message}</FormMessage>}
      {read.permissionIssue && <FormMessage error>{t('当前主机的连接配置文件权限不满足要求。没有自动放宽权限。')}</FormMessage>}
      {creating && <form className="ln-native-create" onSubmit={event => { event.preventDefault(); void create() }}>
        <label className="ln-field"><span>{t('连接名称')}</span><input value={name} onChange={event => setName(event.target.value)} disabled={busy} maxLength={120} autoComplete="off" aria-label={t('MCP 连接名称')} placeholder={t('例如：设计文件、Git 服务')}/></label>
        <label className="ln-field"><span>{t('连接方式')}</span><ChoiceMenu theme={theme} label={t('MCP 连接方式')} value={transport} disabled={busy} choices={[{ value:'http',label:t('HTTP 服务'),description:t('连接一个已部署的 MCP 服务') },{ value:'stdio',label:t('本机程序'),description:t('由 AI 引擎启动指定程序') }]} onChange={value => { setTransport(value as 'http' | 'stdio'); setPairs([]) }}/></label>
        <label className="ln-field"><span>{transport === 'http' ? t('服务地址') : t('程序路径或命令')}</span><input value={endpoint} onChange={event => setEndpoint(event.target.value)} disabled={busy} autoComplete="off" spellCheck={false} aria-label={t('MCP 连接地址')} placeholder={transport === 'http' ? 'https://example.com/mcp' : t('例如：npx 或程序的绝对路径')}/></label>
        {transport === 'stdio' && <label className="ln-field"><span>{t('启动参数')}</span><textarea rows={3} value={args} onChange={event => setArgs(event.target.value)} disabled={busy} spellCheck={false} aria-label={t('MCP 启动参数')} placeholder={t('每行一个参数；不会将它们拼成 Shell 命令')}/></label>}
        <div className="ln-panel-title"><h3>{transport === 'http' ? t('请求头 / 访问令牌') : t('环境变量')}</h3><button type="button" className="ln-action" disabled={busy || pairs.length >= 20} onClick={() => setPairs(value => [...value,{ key:'',value:'' }])}>{t('添加一项')}</button></div>
        {pairs.map((pair,index) => <div className="ln-native-key-value" key={index}><input value={pair.key} onChange={event => setPairs(current => current.map((row,i) => i === index ? { ...row,key:event.target.value } : row))} aria-label={t('连接字段 {0} 名称', index + 1)} placeholder={transport === 'http' ? t('例如：Authorization') : t('例如：SERVICE_TOKEN')} disabled={busy} autoComplete="off" spellCheck={false}/><input type="password" value={pair.value} onChange={event => setPairs(current => current.map((row,i) => i === index ? { ...row,value:event.target.value } : row))} aria-label={t('连接字段 {0} 值', index + 1)} placeholder={t('仅用于当前主机配置')} disabled={busy} autoComplete="new-password"/><IconButton icon="close" label={t('移除连接字段 {0}', index + 1)} disabled={busy} onClick={() => setPairs(current => current.filter((_,i) => i !== index))}/></div>)}
        <p className="ln-native-help">{t('保存只登记定义，不执行程序、不自动启用、不替助手授权。需要 OAuth 的服务请先使用对应客户端完成登录；这里不伪造登录状态。')}</p>
        <footer className="ln-form-actions"><button type="button" className="ln-action" disabled={busy} onClick={() => { setCreating(false); setName(''); setEndpoint(''); setArgs(''); setPairs([]) }}>{t('取消')}</button><button type="submit" className="ln-action is-primary" disabled={busy || !name.trim() || !endpoint.trim()}>{busy ? t('保存中…') : t('保存连接，暂不启用')}</button></footer>
      </form>}
      {read.connections.map(connection => <article className="ln-native-resource" key={connection.serverId}>
        <span className="ln-native-type"><Icon name="globe" size={18}/></span>
        <div className="ln-native-resource-copy">
          <strong>{connection.name}</strong>
          <p>{connection.transport === 'http' ? t('HTTP 服务') : t('本机程序')} · {connection.enabled ? t('已启用') : t('已停用')} · {t('{0} 位助手', connection.assignedAgentIds.length)}</p>
          <small>{connection.authentication.credential === 'none' ? t('未声明凭据') : t('凭据保留在主机')}{connection.risk.level === 'high' ? t(' · 高风险定义') : ''}</small>
          {connection.configurationIssues.map((issue,index) => <p className="ln-native-warning" key={index}>{issue.message}</p>)}
          {connection.transport === 'http' && <ProbeAddress key={read.configDigest} port={port}
            serverId={connection.serverId} configDigest={read.configDigest} disabled={busy || read.permissionIssue || Boolean(read.fileIssue)}
            onReload={() => { void load() }}/>}
        </div>
        <button type="button" className="ln-action" disabled={busy || read.permissionIssue} onClick={() => { if (!connection.enabled && connection.risk.level === 'high') setRisk(connection); else void enable(connection) }}>{connection.enabled ? t('停用') : t('启用')}</button>
      </article>)}
      {!read.connections.length && !creating && <Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name="globe" size={18}/></EmptyMedia><EmptyTitle>{t('还没有工具连接')}</EmptyTitle><EmptyDescription>{t('添加地址或本机程序；保存后默认停用，仍需要为助手明确授权。')}</EmptyDescription></EmptyHeader><EmptyContent><button type="button" className="ln-action" disabled={busy || read.permissionIssue} onClick={() => { setCreating(true); setError(''); setNotice('') }}>{t('添加 MCP')}</button></EmptyContent></Empty>}
    </>}
    <SurfaceDialog open={risk !== null} title={t('启用高风险连接？')} description={t('这一步允许后续运行使用此连接，不会自动为任何助手勾选。')} theme={theme} onClose={() => { if (!busy) setRisk(null) }} className="ln-room-dialog"><div className="ln-room-content"><div className="ln-review-card"><h3>{risk?.name}</h3><p>{risk?.transport === 'stdio' ? t('此连接可能启动本机程序并访问主机资源。') : t('此连接可能访问外部资源并产生副作用。')}</p></div>{error && <FormMessage error>{error}</FormMessage>}<div className="ln-form-actions"><button type="button" className="ln-action" disabled={busy} onClick={() => setRisk(null)}>{t('取消')}</button><button type="button" className="ln-action is-primary" disabled={busy || !risk} onClick={() => { if (risk) void enable(risk,true) }}>{t('确认这条连接并启用')}</button></div></div></SurfaceDialog>
  </section>
}
