// SPDX-License-Identifier: MIT
// Copyright (c) 2026 mikka-current contributors. See THIRD_PARTY_NOTICES.md.
import { useRef, useState } from 'react'
import type { ThreadClient } from '../camp-client'
import { useUiText } from '../interface-language'

type Entry = { id: string; name: string; createdAt: number; lastUsed: number | null }
type Config = { enabled: boolean; endpointUrl: string; model: string; hasApiKey: boolean }
type Change = { id: string; op: string; before: { text: string }[]; after: { text: string } | null }
function snippet(text: string) { const chars = Array.from(text); return chars.slice(0, 96).join('') + (chars.length > 96 ? '…' : '') }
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
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [open, setOpen] = useState(false)
  const [config, setConfig] = useState<Config>(empty)
  const [key, setKey] = useState('')
  const [changes, setChanges] = useState<Change[]>([])
  const [loaded, setLoaded] = useState(false)

  const perform = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true); setMessage('')
    try { await action() } catch { setMessage(t('操作未完成，请重新打开此页核对结果。')) }
    finally { setBusy(false) }
  }
  const loadTokens = async () => {
    const r = await client.request<{ tokens: Entry[]; origin: string }>('mcp.external.tokens.list', {})
    const url = new URL(r.origin)
    if (!Array.isArray(r.tokens) || !['http:', 'https:'].includes(url.protocol) || url.origin !== window.location.origin || url.username || url.password) throw new Error()
    setEntries(r.tokens)
  }
  const toggleTokens = (next: boolean) => {
    setTokensOpen(next)
    if (next && entries === null) void perform(loadTokens)
  }
  const create = () => perform(async () => {
    const r = await client.request<{ token: string; entry: Entry }>('mcp.external.tokens.create', { name: name.trim() || 'CLI' })
    if (!r.token?.startsWith('lom_') || !r.entry?.id) throw new Error()
    setSecret({ id: r.entry.id, value: r.token }); setEntries(v => [...(v ?? []), r.entry]); setTokensOpen(true); setName('')
  })
  const revoke = (id: string) => perform(async () => {
    const r = await client.request<{ revoked: boolean }>('mcp.external.tokens.revoke', { id })
    if (!r.revoked) throw new Error()
    setEntries(v => (v ?? []).filter(row => row.id !== id)); setSecret(v => v?.id === id ? null : v)
  })
  const copy = (value: string) => perform(async () => { await navigator.clipboard.writeText(value); setMessage(t('已复制')) })
  const endpoint = origin + '/api/mcp'
  const claude = secret ? 'claude mcp add --transport http loom "' + endpoint + '" --header "Authorization: Bearer ' + secret.value + '"' : ''
  const codex = secret ? '[mcp_servers.loom]\nurl = ' + JSON.stringify(endpoint) + '\nhttp_headers = { Authorization = "Bearer ' + secret.value + '" }' : ''

  const refreshAdvanced = async () => {
    const [value, log] = await Promise.all([
      client.request<Config>('memory.muse.embedding_config', {}),
      client.request<Change[]>('memory.muse.log', {})
    ])
    if (!Array.isArray(log) || typeof value?.enabled !== 'boolean') throw new Error()
    setConfig(value); setChanges(log); setLoaded(true)
  }
  const advanced = (next: boolean) => { setOpen(next); if (next && !loaded) void perform(refreshAdvanced) }
  const save = (clear: boolean) => perform(async () => {
    await client.request('memory.muse.embedding_config', clear
      ? { enabled: false, endpointUrl: '', model: '', apiKey: '' }
      : { enabled: config.enabled, endpointUrl: config.endpointUrl.trim(), model: config.model.trim(), ...(key ? { apiKey: key } : {}) })
    setKey(''); await refreshAdvanced(); setMessage(t('已保存'))
  })
  const undo = (changeId: string) => perform(async () => {
    await client.request('memory.muse.undo', { changeId }); await refreshAdvanced()
  })
  return <section aria-label={t('外部终端接入')} className="ln-room-content">
    <h3>{t('从外部终端接入 LOOM')} <code>/api/mcp</code></h3>
    <p>{t('在 Claude Code 或 Codex 里查记忆、交付文档。令牌拥有你的所有者权限，只交给信任的终端。')}</p>
    {!web ? <p>{t('请用已登录的所有者网页管理外部令牌。')}</p> : <>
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
      <details open={open} onToggle={e => advanced(e.currentTarget.open)}>
        <summary>{t('随身记忆高级选项')}</summary>
        {loaded && <><p>{t('启用后，相关记忆和查询会发送到所填接口。')}</p>
          <label className="ln-field"><span>{t('向量接口地址')}</span><input type="url" value={config.endpointUrl} onChange={e => setConfig({ ...config, endpointUrl: e.target.value })}/></label>
          <label className="ln-field"><span>{t('模型')}</span><input value={config.model} onChange={e => setConfig({ ...config, model: e.target.value })}/></label>
          <label className="ln-field"><span>{t('接口密钥')}</span><input type="password" autoComplete="new-password" value={key}
            placeholder={config.hasApiKey ? t('已设置') : ''} onChange={e => setKey(e.target.value)}/></label>
          <label><input type="checkbox" checked={config.enabled} onChange={e => setConfig({ ...config, enabled: e.target.checked })}/>{t('启用向量检索')}</label>
          <button type="button" className="ln-action" disabled={busy} onClick={() => void save(false)}>{t('保存')}</button>
          <button type="button" className="ln-action" disabled={busy} onClick={() => void save(true)}>{t('清空接口')}</button>
          <h4>{t('整理记录')}</h4>{changes.length === 0 ? <p>{t('还没有整理记录')}</p> : changes.map(row => <div key={row.id}>
            {row.op === 'merge' ? t('合并') : t('移除')} · <small>{row.id.slice(0, 8)}</small>{' '}
            <p>{t('变更前')}：{snippet((row.before ?? []).map(item => item.text).join('；'))}</p>
            <p>{t('变更后')}：{row.after ? snippet(row.after.text) : t('已移除')}</p>
            <button type="button" className="ln-action" disabled={busy} onClick={() => void undo(row.id)}>{t('撤销')}</button></div>)}</>}
      </details>
    </>}
    {message && <p role="status">{message}</p>}
  </section>
}
