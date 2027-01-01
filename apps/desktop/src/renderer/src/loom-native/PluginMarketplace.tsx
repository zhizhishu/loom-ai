import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { settingsPortKey } from './settings-navigation'
import type { MarketplaceCatalogItem, MarketplaceCatalogResponse, McpExecutionLocation } from '@contracts'
import type { ThreadClient } from '../camp-client'
import { useUiText } from '../interface-language'
import { ChoiceMenu, FormMessage, SurfaceDialog } from './Controls'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { Icon } from './icons'
import { McpLocationField } from './McpConnections'
import { mcpLocationLabel, readMcpConnections } from './mcp-service'
import { filterMarketplace, installMarketplaceMcp, installMarketplaceSkill, listMarketplace } from './marketplace-service'
import './plugin-marketplace.css'

type Props = {
  client: ThreadClient
  theme: 'day' | 'night'
  onChanged(): void
  onOpenMcpTab?(): void
  onManageAssistants?(): void
}

function RiskBadge({ level }: { level: MarketplaceCatalogItem['riskLevel'] }) {
  const t = useUiText()
  if (level === 'low') return null
  return <span className="ln-market-risk" data-testid="marketplace-risk" data-level={level}>
    <Icon name="info" size={14}/>{level === 'high' ? t('高风险') : t('中风险')}
  </span>
}

function CatalogSource({ catalog }: { catalog: MarketplaceCatalogResponse }) {
  const t = useUiText()
  const { source, fetchedAt, fallbackReason } = catalog
  const date = fetchedAt ? new Date(fetchedAt) : null
  return <div className="ln-market-source" data-testid="marketplace-source" data-source={source}>
    <Icon name={source === 'online' ? 'globe' : source === 'cache' ? 'clock' : 'sparkle'} size={16}/>
    <strong>{source === 'online' ? t('在线市场') : source === 'cache' ? t('本机缓存') : t('内置精选')}</strong>
    {date && !Number.isNaN(date.getTime()) && <time dateTime={date.toISOString()}>
      {date.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}
    </time>}
    {fallbackReason && source !== 'online' && <small>{source === 'cache'
      ? t('暂时连不上市场，显示上次保存的内容。') : t('在线内容暂不可用，仍可安装精选插件。')}</small>}
  </div>
}

function Disclosure({ item, testId = 'marketplace-disclosure' }: { item: MarketplaceCatalogItem; testId?: string }) {
  const t = useUiText()
  const permission = item.disclosure
  const source = item.sourceLabel ? (item.sourceLabel === 'LOOM 精选' ? t('LOOM 精选') : item.sourceLabel) : t('来源未知')
  const risk = item.riskLevel === 'high' ? t('高风险') : item.riskLevel === 'medium' ? t('中风险') : t('低风险')
  return <section className="ln-market-disclosure" data-testid={testId}>
    <div className="ln-market-meta"><strong>{item.installed ? t('安装与权限') : t('安装前请确认')}</strong></div>
    <div className="ln-market-meta" data-testid="marketplace-detail-meta">
      <span data-testid="marketplace-detail-source">{t('来源：{0}', source)}</span>
      <span className="ln-market-risk" data-level={item.riskLevel} data-testid="marketplace-detail-risk">{t('风险：{0}', risk)}</span>
      <span data-testid="marketplace-detail-status">{t('安装状态：{0}', item.installed ? t('已安装') : t('未安装'))}</span>
    </div>
    <p>{t(permission.summary)}</p>
    <ul>
      <li>{permission.writesMarkdownOnly ? t('只保存 Markdown 文件。') : t('只保存到 LOOM，默认停用。')}</li>
      <li>{permission.runsLocalCommand ? t('使用时会运行系统命令。') : t('不会启动本机程序。')}</li>
      {permission.accessesRemoteNetwork && <li>{t('需要访问外部网络。')}</li>}
      {permission.requiresCredentials && <li>{t('需要提供密钥，密钥由 LOOM 主机保管。')}</li>}
      {item.kind === 'mcp' && <li>{t('MCP 默认停用；安装不代表已启用或已授权，启用和分配需单独确认。')}</li>}
      <li>{t('不会修改外部 CLI 的配置。')}</li>
    </ul>
    {item.sourceUrl && <small data-testid="marketplace-detail-source-url">{t('来源链接：{0}', item.sourceUrl)}</small>}
    {item.markdownPreview && <details>
      <summary>{t('预览 Markdown')}</summary>
      <pre dir="auto">{item.markdownPreview}</pre>
    </details>}
  </section>
}

function CatalogDetails({ item, name, children }: { item: MarketplaceCatalogItem; name: string; children: ReactNode }) {
  const t = useUiText()
  const [open, setOpen] = useState(false)
  const id = useId()
  const toggle = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(false)
  useEffect(() => {
    // Only a real collapse returns focus; opening or unrelated renders must not steal it.
    if (wasOpen.current && !open) toggle.current?.focus()
    wasOpen.current = open
  }, [open])
  return <>
    <footer>
      <button type="button" ref={toggle} className="ln-text-action" data-testid="marketplace-details"
        aria-expanded={open} aria-controls={id}
        aria-label={open ? t('收起详情：{0}', name) : t('查看详情：{0}', name)}
        onClick={() => setOpen(value => !value)}>
        {open ? t('收起详情') : t('查看详情')}
      </button>
      {children}
    </footer>
    <div id={id} hidden={!open} data-testid="marketplace-card-detail">
      {open && <Disclosure item={item} testId="marketplace-card-disclosure"/>}
    </div>
  </>
}

function TemplateFields({ item, disabled, location, theme, onChange }: {
  item: MarketplaceCatalogItem; disabled: boolean; location: McpExecutionLocation; theme: Props['theme']
  onChange(location: McpExecutionLocation): void
}) {
  const t = useUiText()
  return <>
    <label className="ln-field"><span>{t('连接名称')}</span>
      <input name="name" data-testid="marketplace-name" defaultValue={item.slug} required maxLength={64}
        autoComplete="off" spellCheck={false} pattern={'[a-zA-Z0-9][a-zA-Z0-9_\\-]*'}/>
    </label>
    <McpLocationField theme={theme} value={location} onChange={onChange} disabled={disabled} testId="marketplace-execution-location"/>
    {item.transport === 'http' ? <label className="ln-field"><span>{t('服务地址')}</span>
      <input name="endpoint" type="url" defaultValue={item.defaultEndpoint ?? ''} required
        spellCheck={false} autoComplete="off" pattern="https://.+" placeholder="https://example.com/mcp"/>
      <small>{t('只向你信任的 HTTPS 地址发送密钥。')}</small>
    </label> : <>
      <div className="ln-field"><span>{t('启动命令')}</span>
        <code>{[item.defaultEndpoint, ...(item.defaultArgs ?? [])].join(' ')}</code>
      </div>
      {item.id === 'mcp:filesystem' && <label className="ln-field"><span>{t('允许访问的目录')}</span>
        <input required name="directory" spellCheck={false} autoComplete="off" placeholder={t('程序运行时能访问的绝对路径')}/>
      </label>}
    </>}
    {(['env', 'headers'] as const).map(group => (group === 'env' ? item.requiredEnvKeys : item.requiredHeaderKeys)?.map(key =>
      <label className="ln-field" key={group + ':' + key}><span>{group === 'env' ? t('环境变量') : t('请求头')} · {key}</span>
        <input required name={group + ':' + key} type="password" autoComplete="new-password" spellCheck={false}
          placeholder={key === 'Authorization' ? t('例如：Bearer 加上你的令牌') : t('输入密钥')}/>
      </label>))}
  </>
}

function InstallDialog({ client, item, theme, open, onClose, onInstalled, trigger }: {
  client: ThreadClient; item: MarketplaceCatalogItem; theme: Props['theme']; open: boolean
  onClose(): void; onInstalled(): void; trigger: HTMLButtonElement
}) {
  const t = useUiText()
  const [location, setLocation] = useState(item.defaultLocation)
  const [digest, setDigest] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const form = useRef<HTMLFormElement>(null)
  const writing = useRef(false)
  const mounted = useRef(true)
  const mcp = item.kind === 'mcp'
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (!mcp || !open) return
    let active = true
    setDigest(null)
    void readMcpConnections(client).then(result => {
      if (active) setDigest(result.status === 'ready' && !result.fileIssue && !result.permissionIssue ? result.configDigest : '')
    })
    return () => { active = false }
  }, [client, mcp, open, revision])

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (writing.current || busy || !open) return
    writing.current = true
    setBusy(true)
    setError('')
    try {
      if (mcp) {
        if (!digest) { setError(t('请先重新读取连接配置。')); return }
        const result = await installMarketplaceMcp(client, item, digest, location, new FormData(event.currentTarget))
        if (!mounted.current) return
        if (result.status === 'conflict') {
          setDigest('')
          setError(t('连接列表有变动。请重新读取配置，核对后再安装。'))
          return
        }
        if (result.status !== 'ok') {
          setError(t('连接未保存，请检查名称、地址和必填项。'))
          return
        }
      } else {
        const result = await installMarketplaceSkill(client, item)
        if (!mounted.current) return
        if (result.status !== 'installed' && result.status !== 'already_installed') {
          setError(result.message ? t(result.message) : t('未能安装这个 Skill，请检查来源。'))
          return
        }
      }
    } catch {
      if (mounted.current) {
        setError(t('暂时无法确认安装结果。请刷新市场后再试。'))
      }
      return
    } finally {
      writing.current = false
      if (mounted.current) setBusy(false)
    }
    if (!mounted.current) return
    form.current?.reset()
    onInstalled()
  }
  const close = () => {
    if (writing.current || busy) return
    form.current?.reset()
    onClose()
  }
  return <SurfaceDialog open={open} theme={theme} className="ln-market-dialog"
    title={t('安装 {0}', item.sourceLabel === 'LOOM 精选' ? t(item.name) : item.name)}
    description={mcp ? t('安装不会启动服务，也不会自动分配给助手。') : t('安装后，请在助手的能力页选择这个 Skill。')}
    closeLabel={t('关闭窗口')} onClose={close}
    onCloseAutoFocus={event => { event.preventDefault(); (trigger.disabled ? trigger.closest('article') : trigger)?.focus() }}>
    <form ref={form} onSubmit={event => { void submit(event) }} autoComplete="off">
      <div className="ln-market-scroll">
        <Disclosure item={item}/>
        {mcp && <fieldset disabled={busy}>
          <TemplateFields item={item} location={location} onChange={setLocation} disabled={busy} theme={theme}/>
        </fieldset>}
      </div>
      {error ? <FormMessage error>{error}</FormMessage> : mcp && digest === '' &&
        <FormMessage error>{t('无法读取 MCP 配置，请检查「工具连接」。')}</FormMessage>}
      <footer className="ln-form-actions">
        {mcp && digest === '' && <button type="button" className="ln-action" disabled={busy} onClick={() => {
          setError(''); setDigest(null); setRevision(value => value + 1)
        }}>{t('重新读取配置')}</button>}
        <button type="button" className="ln-action" disabled={busy} onClick={close}>{t('取消')}</button>
        <button type="submit" className="ln-action is-primary" data-testid="marketplace-confirm"
          disabled={busy || !open || (mcp && !digest)}>
          {busy ? t('安装中…') : mcp && digest === null ? t('正在读取连接…') : t('确认安装')}
        </button>
      </footer>
    </form>
  </SurfaceDialog>
}

export function PluginMarketplace(props: Props): React.JSX.Element {
  // Reset the entire search, disclosure and install state before any request on a new Host.
  return <MarketplaceSession key={settingsPortKey(props.client)} {...props}/>
}

function MarketplaceSession({ client, theme, onChanged, onOpenMcpTab, onManageAssistants }: Props): React.JSX.Element {
  const t = useUiText()
  const [search, setSearch] = useState({ query: '', forceRefresh: false })
  const [kind, setKind] = useState<'all' | MarketplaceCatalogItem['kind']>('all')
  const [location, setLocation] = useState<'all' | McpExecutionLocation>('all')
  const [result, setResult] = useState<{
    client: ThreadClient; search: typeof search; catalog: MarketplaceCatalogResponse | null
  } | null>(null)
  const [review, setReview] = useState<{
    client: ThreadClient; item: MarketplaceCatalogItem; trigger: HTMLButtonElement; open: boolean; revision: number
  } | null>(null)
  const [installed, setInstalled] = useState<MarketplaceCatalogItem | null>(null)
  const current = result?.client === client ? result : null
  const loading = current?.search !== search
  const catalog = current?.catalog
  useEffect(() => {
    let active = true
    const query = search.query.trim()
    const load = async () => {
      const next = await listMarketplace(client, {
        kind: 'all', ...(query ? { query } : {}), ...(search.forceRefresh ? { forceRefresh: true } : {})
      }).catch(() => null)
      if (active) setResult({ client, search, catalog: next })
    }
    // Keep controls responsive while typing; a stale response must not replace a newer search.
    const delay = query && !search.forceRefresh ? window.setTimeout(load, 300) : undefined
    if (delay === undefined) void load()
    return () => { active = false; window.clearTimeout(delay) }
  }, [client, search])

  const items = filterMarketplace(catalog?.items ?? [], kind, location)
  const filtered = Boolean(search.query.trim() || kind !== 'all' || location !== 'all')
  const dismiss = () => setReview(previous => previous && { ...previous, open: false })
  const finish = (item: MarketplaceCatalogItem) => {
    dismiss()
    setResult(previous => !previous?.catalog || previous.client !== client ? previous : {
      ...previous, catalog: { ...previous.catalog,
        items: previous.catalog.items.map(row => row.id === item.id ? { ...row, installed: true } : row) }
    })
    setInstalled(item)
    onChanged()
  }
  return <section className="ln-market" aria-label={t('发现市场')}>
    <div className="ln-market-toolbar">
      <label className="ln-market-search">
        <Icon name="search" size={16}/>
        <input type="search" data-testid="marketplace-search" value={search.query}
          placeholder={t('搜索 Skill 或 MCP')} aria-label={t('搜索插件')} maxLength={100}
          onChange={event => { setInstalled(null); setSearch({ query: event.target.value, forceRefresh: false }) }}/>
      </label>
      <div className="ln-market-filters">
        <div><span>{t('类型')}</span>
          <ChoiceMenu label={t('类型')} theme={theme} value={kind} testId="marketplace-kind"
            choices={[{ value: 'all', label: t('全部') }, { value: 'skill', label: 'Skill' }, { value: 'mcp', label: 'MCP' }]}
            onChange={value => setKind(value as typeof kind)}/>
        </div>
        <div><span>{t('运行位置')}</span>
          <ChoiceMenu label={t('运行位置')} theme={theme} value={location} testId="marketplace-location"
            choices={[{ value: 'all', label: t('全部') }, { value: 'host', label: mcpLocationLabel('host') },
              { value: 'node', label: mcpLocationLabel('node') }]}
            onChange={value => setLocation(value as typeof location)}/>
        </div>
      </div>
    </div>
    <div className="ln-market-status">
      <div role="status">
        {loading ? t('正在读取市场…') : catalog && <CatalogSource catalog={catalog}/>}
      </div>
      <button type="button" className="ln-action" data-testid="marketplace-refresh" disabled={loading}
        onClick={() => { setInstalled(null); setSearch({ query: search.query, forceRefresh: true }) }}>
        <Icon name="refresh" size={14}/>{t('刷新')}
      </button>
    </div>
    {installed && review?.client === client && <div className="ln-market-result">
      <FormMessage>{installed.kind === 'skill' ? t('已安装，去分配给助手') : t('已安装，尚未启用')}</FormMessage>
      {installed.kind === 'skill' && onManageAssistants &&
        <button type="button" className="ln-action" onClick={onManageAssistants}>{t('管理助手')}</button>}
      {installed.kind === 'mcp' && onOpenMcpTab &&
        <button type="button" className="ln-action" onClick={onOpenMcpTab}>{t('工具连接')}</button>}
    </div>}
    {!loading && !catalog && <FormMessage error>{t('无法读取市场。请确认你有管理权限，再点刷新。')}</FormMessage>}
    {!loading && catalog && !items.length && <Empty className="ln-empty--inline">
      <EmptyHeader>
        <EmptyMedia variant="icon"><Icon name="search" size={18}/></EmptyMedia>
        <EmptyTitle>{filtered ? t('没有找到匹配的插件') : t('市场暂时没有插件')}</EmptyTitle>
        <EmptyDescription>{filtered ? t('试试其他关键词，或换个类型和运行位置。') : t('稍后刷新，再看看有没有新插件。')}</EmptyDescription>
      </EmptyHeader>
      {filtered && <EmptyContent>
        <button type="button" className="ln-action" onClick={() => {
          setKind('all'); setLocation('all'); setSearch({ query: '', forceRefresh: false })
        }}>{t('清除筛选')}</button>
      </EmptyContent>}
    </Empty>}
    <div className="ln-market-grid" aria-busy={loading}>
      {items.map(item => {
        const curated = item.sourceLabel === 'LOOM 精选'
        const name = curated ? t(item.name) : item.name
        return <article key={item.id} className="ln-market-card" tabIndex={-1} data-testid="marketplace-card"
          data-item-id={item.id} data-kind={item.kind} data-location={item.defaultLocation}
          data-risk={item.riskLevel} data-installed={item.installed}>
          <header>
            <span className="ln-market-symbol"><Icon name={item.kind === 'skill' ? 'file' : 'command'} size={18}/></span>
            <div><h3 dir="auto">{name}</h3>
              <small>{curated ? t('LOOM 精选') : item.sourceLabel}
                {item.installCount != null && <> · {t('{0} 次安装', item.installCount.toLocaleString())}</>}
              </small>
            </div>
          </header>
          <p dir="auto">{t(item.summary)}</p>
          <div className="ln-market-meta">
            <span>{item.kind === 'skill' ? 'Skill' : 'MCP'}</span>
            <span><Icon name={item.defaultLocation === 'host' ? 'globe' : 'computer'} size={13}/>{mcpLocationLabel(item.defaultLocation)}</span>
            <RiskBadge level={item.riskLevel}/>
          </div>
          <CatalogDetails item={item} name={name}>
            <button type="button" className={item.installed ? 'ln-action' : 'ln-action is-primary'} data-testid="marketplace-install"
              disabled={loading || item.installed} aria-label={item.installed ? t('{0} 已安装', name) : t('查看并安装 {0}', name)}
              onClick={event => {
                const trigger = event.currentTarget
                setInstalled(null)
                setReview(previous => ({ client, item, trigger, open: true, revision: (previous?.revision ?? 0) + 1 }))
              }}>
              <Icon name={item.installed ? 'check' : 'plus'} size={14}/>{item.installed ? t('已安装') : t('查看并安装')}
            </button>
          </CatalogDetails>
        </article>
      })}
    </div>
    {review?.client === client && <InstallDialog key={review.revision} client={client} theme={theme}
      item={review.item} open={review.open} trigger={review.trigger}
      onClose={dismiss} onInstalled={() => finish(review.item)}/>}
  </section>
}
