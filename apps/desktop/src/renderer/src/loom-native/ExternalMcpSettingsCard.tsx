// SPDX-License-Identifier: MIT
// Copyright (c) 2026 mikka-current contributors. See THIRD_PARTY_NOTICES.md.
import { useRef, useState } from 'react'
import type { ThreadClient } from '../camp-client'
import { useUiText } from '../interface-language'

type Entry = { id: string; name: string; createdAt: number; lastUsed: number | null }
type Config = { enabled: boolean; endpointUrl: string; model: string; hasApiKey: boolean; allowUnmatched?: boolean }
type Change = { id: string; op: string; before: { text: string }[]; after: { text: string } | null }
function snippet(text: string) { const chars = Array.from(text); return chars.slice(0, 96).join('') + (chars.length > 96 ? '…' : '') }
function configReply(value: Config): Config {
  if (typeof value?.enabled !== 'boolean' || typeof value.endpointUrl !== 'string' ||
      typeof value.model !== 'string' || typeof value.hasApiKey !== 'boolean') throw new Error()
  return value
}
function isFailure(error: unknown, ...codes: string[]) {
  if (!error || typeof error !== 'object') return false
  return ('code' in error && codes.includes(String(error.code))) ||
    ('message' in error && typeof error.message === 'string' && codes.includes(error.message))
}
/** Web's token route throws HttpRequestError(403, 'mcp_token_denied'); the Owner-only
 *  Core routes throw 403 owner_only. Any 403 here is an Owner-scope denial, never a
 *  reason to keep showing credential controls. */
function isOwnerDenied(error: unknown) {
  if (!error || typeof error !== 'object') return false
  return ('status' in error && error.status === 403) ||
    isFailure(error, 'owner_required', 'owner_only', 'mcp_token_denied')
}
const empty: Config = { enabled: false, endpointUrl: '', model: '', hasApiKey: false }

export function ExternalMcpSettingsCard({ client }: { client: ThreadClient }) {
  // Remount on a new host/client. An old host's token must never appear in its replacement's UI.
  const last = useRef({ client, key: 0 })
  if (last.current.client !== client) last.current = { client, key: last.current.key + 1 }
  return <Connection key={last.current.key} client={client}/>
}

function Connection({ client }: { client: ThreadClient }) {
  const t = useUiText()
  const web = typeof window !== 'undefined' && ['http:', 'https:'].includes(window.location.protocol)
  const origin = web ? window.location.origin : ''
  const [entries, setEntries] = useState<Entry[] | null>(null)
  const [tokensOpen, setTokensOpen] = useState(false)
  const [name, setName] = useState('')
  const [secret, setSecret] = useState<{ id: string; value: string } | null>(null)
  const inFlight = useRef(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [open, setOpen] = useState(false)
  const [config, setConfig] = useState<Config>(empty)
  const [saved, setSaved] = useState<Config>(empty)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [key, setKey] = useState('')
  const [changes, setChanges] = useState<Change[] | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [ownerDenied, setOwnerDenied] = useState(false)

  const perform = async (action: () => Promise<void>) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true); setMessage('')
    try { await action() } catch (error) {
      if (isOwnerDenied(error)) {
        setOwnerDenied(true); setSecret(null)
        setMessage(t('请用已登录的所有者网页管理外部令牌。'))
      } else setMessage(t('操作未完成，请重新打开此页核对结果。'))
    }
    finally { inFlight.current = false; setBusy(false) }
  }
  const loadTokens = async () => {
    const r = await client.request<{ tokens: Entry[]; origin: string }>('mcp.external.tokens.list', {})
    const url = new URL(r.origin)
    if (!Array.isArray(r.tokens) || !['http:', 'https:'].includes(url.protocol) || url.origin !== window.location.origin || url.username || url.password) throw new Error()
    setEntries(r.tokens); setOwnerDenied(false)
  }
  const toggleTokens = (next: boolean) => {
    setTokensOpen(next)
    if (next && entries === null) void perform(loadTokens)
  }
  const create = () => perform(async () => {
    const r = await client.request<{ token: string; entry: Entry }>('mcp.external.tokens.create', { name: name.trim() || 'CLI' })
    if (!r.token?.startsWith('lom_') || !r.entry?.id) throw new Error()
    setOwnerDenied(false)
    setSecret({ id: r.entry.id, value: r.token }); setEntries(v => [...(v ?? []), r.entry]); setTokensOpen(true); setName('')
  })
  const revoke = (id: string) => perform(async () => {
    const r = await client.request<{ revoked: boolean }>('mcp.external.tokens.revoke', { id })
    if (!r.revoked) throw new Error()
    setOwnerDenied(false)
    setEntries(v => (v ?? []).filter(row => row.id !== id)); setSecret(v => v?.id === id ? null : v)
  })
  const copy = (value: string) => perform(async () => { await navigator.clipboard.writeText(value); setMessage(t('已复制')) })
  const endpoint = origin + '/api/mcp'
  const claude = secret ? 'claude mcp add --transport http loom "' + endpoint + '" --header "Authorization: Bearer ' + secret.value + '"' : ''
  const codex = secret ? '[mcp_servers.loom]\nurl = ' + JSON.stringify(endpoint) + '\nhttp_headers = { Authorization = "Bearer ' + secret.value + '" }' : ''

  const refreshLog = async () => {
    setConfirmId(null); setChanges(null)
    const log = await client.request<Change[]>('memory.muse.log', {})
    if (!Array.isArray(log)) throw new Error()
    setChanges(log)
  }
  const acceptConfig = (value: Config) => {
    configReply(value); setConfig(value); setSaved(value); setKey(''); setLoaded(true); setOwnerDenied(false)
  }
  const refreshAdvanced = async () => {
    // Read the Owner-only configuration before requesting any personal history.
    const value = await client.request<Config>('memory.muse.embedding_config', {})
    acceptConfig(value)
    await refreshLog()
  }
  const advanced = (next: boolean) => {
    setOpen(next); setConfirmId(null)
    if (next && !loaded) void perform(refreshAdvanced)
  }
  const scopeSupported = typeof saved.allowUnmatched === 'boolean'
  const savedEndpoint = !!saved.endpointUrl && config.endpointUrl.trim() === saved.endpointUrl
  const canGrant = scopeSupported && saved.enabled && config.enabled && savedEndpoint
  const save = (clear: boolean) => perform(async () => {
    const value = await client.request<Config>('memory.muse.embedding_config', clear
      ? { enabled: false, endpointUrl: '', model: '', apiKey: '' }
      : { enabled: config.enabled, endpointUrl: config.endpointUrl.trim(), model: config.model.trim(),
          ...(scopeSupported && (!config.enabled || !savedEndpoint) ? { allowUnmatched: false } : {}),
          ...(key ? { apiKey: key } : {}) })
    acceptConfig(value); setMessage(t('已保存'))
  })
  const setScope = (allowUnmatched: boolean) => perform(async () => {
    if (!canGrant) return
    try {
      const reply = configReply(await client.request<Config>('memory.muse.embedding_config',
        allowUnmatched ? { endpointUrl: saved.endpointUrl, allowUnmatched: true } : { allowUnmatched: false }))
      if (reply.allowUnmatched !== allowUnmatched || reply.endpointUrl !== saved.endpointUrl) throw new Error()
      setSaved(reply); setConfig(current => ({ ...current, allowUnmatched: reply.allowUnmatched }))
    } catch {
      setLoaded(false); setChanges(null); setConfirmId(null); setKey('')
      setMessage(t('无法确认向量授权状态，请重新读取设置。'))
    }
  })
  const undo = (changeId: string) => perform(async () => {
    setConfirmId(null)
    await client.request('memory.muse.undo', { changeId }); await refreshLog()
  })
  const clearLog = () => perform(async () => {
    if (!confirmId) return
    const expectedLatestChangeId = confirmId
    setConfirmId(null)
    try {
      const receipt = await client.request<{ cleared: number }>('memory.muse.clear_log', { expectedLatestChangeId })
      if (!Number.isSafeInteger(receipt?.cleared) || receipt.cleared < 1) throw new Error()
    } catch (error) {
      setChanges(null)
      setMessage(isFailure(error, 'operation_not_admitted', 'renderer_core_method_unsupported', 'method_not_found', '-32601', '尚未开放此 Web 操作：memory.muse.clear_log')
        ? t('此服务不支持清空撤销历史，请升级服务后再试。')
        : isFailure(error, 'memory_log_changed') ? t('撤销历史已变更。请刷新记录，然后重新确认。')
        : t('无法确认撤销历史已清空。请刷新记录；若服务不支持此操作，请先升级。'))
      return
    }
    try { await refreshLog(); setMessage(t('已清空撤销历史。')) }
    catch { setMessage(t('撤销历史已清空，但未能刷新列表。请重新读取记录。')) }
  })
  return <section aria-label={t('外部终端接入')} className="ln-room-content" data-mcp-direction="outward">
    <h3>{t('从外部终端接入 LOOM')} <code>/api/mcp</code></h3>
    <div className="ln-mcp-badges" data-testid="mcp-outward-summary">
      <span>{t('当前主机')} · {web ? origin : t('本机')}</span>
      <span>{t('范围')} · {t('所有者')}</span>
    </div>
    <p>{t('在 Claude Code 或 Codex 里查记忆、交付文档。令牌拥有你的所有者权限，只交给信任的终端。')}</p>
    {!web ? <p>{t('请用已登录的所有者网页管理外部令牌。')}</p>
      : ownerDenied ? <p role="alert">{t('请用已登录的所有者网页管理外部令牌。')}</p>
      : <>
      <label className="ln-field"><span>{t('终端名称')}</span><input value={name} maxLength={80} placeholder="CLI" onChange={e => setName(e.target.value)}/></label>
      <button type="button" className="ln-action is-primary" disabled={busy} onClick={() => void create()}>{t('生成访问令牌')}</button>
      {secret && <div><p>{t('只显示这一次。复制后请收起。')}</p>
        <label className="ln-field"><span>{t('访问令牌')}</span><input readOnly value={secret.value} spellCheck={false} autoComplete="off"/></label>
        <button type="button" className="ln-action" disabled={busy} onClick={() => void copy(claude)}>{t('复制 Claude Code 命令')}</button>
        <button type="button" className="ln-action" disabled={busy} onClick={() => void copy(codex)}>{t('复制 Codex 配置')}</button>
        <button type="button" className="ln-action" onClick={() => setSecret(null)}>{t('收起令牌')}</button></div>}
      <details open={tokensOpen} onToggle={e => toggleTokens(e.currentTarget.open)}>
        <summary>{t('已签发的访问令牌')}</summary>
        {(entries ?? []).map(row => <div className="ln-panel-title" key={row.id}><span>{row.name} <small>{row.lastUsed ? new Date(row.lastUsed * 1000).toLocaleString() : t('尚未使用')}</small></span>
          <button type="button" className="ln-action" disabled={busy} onClick={() => void revoke(row.id)}>{t('吊销')}</button></div>)}
      </details>
    </>}
    <details open={open} onToggle={e => advanced(e.currentTarget.open)}>
      <summary>{t('随身记忆高级选项')}</summary>
      <p>{t('个人随身记忆用于所有者授权的外部终端和显式快聊，不与助手记忆自动同步。只有所有者可以管理这些设置。')}</p>
      {!loaded && <button type="button" className="ln-action" disabled={busy} onClick={() => void perform(refreshAdvanced)}>{t('重新读取设置')}</button>}
      {loaded && <>
        <label className="ln-field"><span>{t('向量接口地址')}</span><input type="url" value={config.endpointUrl} disabled={busy}
          onChange={e => { setKey(''); setConfig({ ...config, endpointUrl: e.target.value }) }}/></label>
        <label className="ln-field"><span>{t('模型')}</span><input value={config.model} disabled={busy} onChange={e => setConfig({ ...config, model: e.target.value })}/></label>
        <label className="ln-field"><span>{t('接口密钥')}</span><input type="password" autoComplete="new-password" value={key} disabled={busy}
          placeholder={savedEndpoint && config.hasApiKey ? t('已设置') : ''} onChange={e => setKey(e.target.value)}/></label>
        <label><input type="checkbox" checked={config.enabled} disabled={busy || (!scopeSupported && !saved.enabled)}
          onChange={e => setConfig({ ...config, enabled: e.target.checked })}/>{t('启用向量检索')}</label>
        <label><input type="checkbox" checked={canGrant && saved.allowUnmatched === true} disabled={busy || !canGrant}
          onChange={e => void setScope(e.target.checked)}/>{t('允许发送关键词未命中的记忆，改善语义搜索')}</label>
        {scopeSupported ? <><p className="ln-native-help">{t('启用向量检索时，所填接口会收到查询和选取的记忆原文。未命中授权关闭时仍会发送查询和本地匹配的记忆。')}</p>
          <p className="ln-native-help">{t('授权开关立即生效。新接口或更换接口后，先保存并启用，再单独授权。')}</p></>
          : <p className="ln-native-warning">{t('此服务不支持限制未命中记忆的外发。请先升级服务，或关闭向量检索。')}</p>}
        <button type="button" className="ln-action" disabled={busy || (!scopeSupported && config.enabled)} onClick={() => void save(false)}>{t('保存')}</button>
        <button type="button" className="ln-action" disabled={busy} onClick={() => void save(true)}>{t('清空接口')}</button>
        <h4>{t('整理记录')}</h4>
        {changes === null ? <button type="button" className="ln-action" disabled={busy} onClick={() => void perform(refreshLog)}>{t('刷新记录')}</button>
          : !changes.length ? <p>{t('还没有整理记录')}</p> : <>
          {changes.map(row => <div key={row.id}>
            {row.op === 'merge' ? t('合并') : t('移除，可撤销')} · <small>{row.id.slice(0, 8)}</small>{' '}
            <p>{t('变更前')}：{snippet((row.before ?? []).map(item => item.text).join('；'))}</p>
            <p>{t('变更后')}：{row.after ? snippet(row.after.text) : t('已移除')}</p>
            <button type="button" className="ln-action" disabled={busy || !!confirmId} onClick={() => void undo(row.id)}>{t('撤销')}</button></div>)}
          {confirmId ? <div className="ln-review-card" role="group" aria-label={t('清空撤销历史')}>
            <p>{t('所有撤销记录将永久清除，现存记忆不受影响。')}</p>
            <p>{t('包括列表中未显示的撤销记录；不会删除原聊天、备份或外部服务副本。')}</p>
            <div className="ln-form-actions">
              <button type="button" className="ln-action" disabled={busy} onClick={() => setConfirmId(null)}>{t('取消')}</button>
              <button type="button" className="ln-action" disabled={busy} onClick={() => void clearLog()}>{t('确认清空撤销历史')}</button>
            </div></div> : <button type="button" className="ln-action" disabled={busy || !changes[0]?.id}
              onClick={() => setConfirmId(changes[0]?.id || null)}>{t('清空撤销历史')}</button>}
        </>}
      </>}
    </details>
    {message && <p role="status">{message}</p>}
  </section>
}
