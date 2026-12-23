import { useEffect, useState } from 'react'
import { FormMessage } from '../../desktop/src/renderer/src/loom-native/Controls'
import { SettingsLoading } from '../../desktop/src/renderer/src/loom-native/SettingsPrimitives'
import type { AdminConsolePort } from './AdminConsole'
import { authMailError, useAuthMailText } from './auth-mail-copy'

type Transport = 'smtp' | 'http' | 'auto'
type Security = 'starttls' | 'ssl'
type Smtp = { host: string; port: number; security: Security; user: string }
type Credential = { action: 'retain' | 'clear' } | { action: 'replace'; value: string }

export type AdminMailConfig = {
  source: 'env' | 'stored' | 'none'
  transport: Transport
  from: string
  smtp?: (Smtp & { passwordSet: boolean }) | null
  http?: { url: string; keySet: boolean } | null
  originReady: boolean
  mailEnabled: boolean
}
export type AdminMailConfigInput = {
  transport: Transport
  from: string
  smtp?: Smtp & { password: Credential }
  http?: { url: string; key: Credential }
}

function fields(config: AdminMailConfig) {
  return {
    transport: config.transport, from: config.from,
    host: config.smtp?.host ?? '', port: String(config.smtp?.port ?? 587),
    security: config.smtp?.security ?? 'starttls', user: config.smtp?.user ?? '', password: '',
    url: config.http?.url ?? '', key: ''
  }
}

function credential(value: string, retain: boolean): Credential {
  return value ? { action: 'replace', value } : { action: retain ? 'retain' : 'clear' }
}

export function MailSettings({ port }: { port: AdminConsolePort }) {
  const t = useAuthMailText()
  const [config, setConfig] = useState<AdminMailConfig | null>(null)
  const [failure, setFailure] = useState('')
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!port.adminMailConfig) return
    let current = true
    setFailure('')
    void port.adminMailConfig().then(value => {
      if (current) setConfig(value)
    }).catch(cause => { if (current) setFailure(authMailError(cause)) })
    return () => { current = false }
  }, [port, retry])
  if (!port.adminMailConfig) return <FormMessage>{t('当前版本不支持设置发信邮箱')}</FormMessage>
  if (failure) return <div className="ln-settings-rows ln-settings-inset ln-admin-panel">
    <FormMessage error>{t(failure)}</FormMessage>
    <button className="ln-action" type="button" onClick={() => setRetry(value => value + 1)}>{t('重试')}</button>
  </div>
  if (!config) return <SettingsLoading label={t('正在加载发信设置…')} rows={3}/>
  return <MailForm port={port} initial={config}/>
}

function MailForm({ port, initial }: { port: AdminConsolePort; initial: AdminMailConfig }) {
  const t = useAuthMailText()
  const [saved, setSaved] = useState(initial)
  const [draft, setDraft] = useState(() => fields(initial))
  const [busy, setBusy] = useState<'save' | 'test' | null>(null)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [recipient, setRecipient] = useState('')
  const managed = saved.source === 'env'
  const dirty = JSON.stringify(draft) !== JSON.stringify(fields(saved))
  const smtp = draft.transport !== 'http'
  const http = draft.transport !== 'smtp'
  const keepPassword = saved.transport === draft.transport && !!saved.smtp?.passwordSet
    && saved.smtp.host === draft.host.trim() && saved.smtp.port === Number(draft.port)
    && saved.smtp.security === draft.security && saved.smtp.user === draft.user.trim()
  const keepKey = saved.transport === draft.transport && !!saved.http?.keySet && saved.http.url === draft.url.trim()
  const ready = !dirty && saved.mailEnabled && saved.originReady && saved.source !== 'none'
  const update = (changes: Partial<typeof draft>) => {
    setError(''); setMessage('')
    setDraft(previous => ({ ...previous, ...changes }))
  }
  const save = async () => {
    if (!port.saveAdminMailConfig || managed || busy) return
    const input: AdminMailConfigInput = { transport: draft.transport, from: draft.from.trim() }
    if (smtp && (draft.transport === 'smtp' || draft.host.trim() || draft.user.trim() || draft.password)) {
      input.smtp = { host: draft.host.trim(), port: Number(draft.port), security: draft.security,
        user: draft.user.trim(), password: credential(draft.password, keepPassword) }
    }
    if (http && (draft.transport === 'http' || draft.url.trim() || draft.key)) {
      input.http = { url: draft.url.trim(), key: credential(draft.key, keepKey) }
    }
    setBusy('save'); setError(''); setMessage('')
    try {
      const next = await port.saveAdminMailConfig(input)
      setSaved(next); setDraft(fields(next)); setMessage('已保存')
    } catch (cause) { setError(authMailError(cause)) }
    finally { setBusy(null) }
  }
  const send = async () => {
    if (!port.testMail || !ready || busy) return
    setBusy('test'); setError(''); setMessage('')
    try {
      await port.testMail(recipient.trim())
      setMessage('已提交测试邮件，请查看收件箱')
    } catch (cause) { setError(authMailError(cause)) }
    finally { setBusy(null) }
  }

  return <>
    <form className="ln-settings-rows ln-settings-inset ln-admin-panel" onSubmit={event => { event.preventDefault(); void save() }}>
      <fieldset className="ln-admin-form" disabled={managed || !!busy || !port.saveAdminMailConfig}>
        <div className="ln-admin-tabs ln-admin-wide ln-segment-tabs" role="group" aria-label={t('发信方式')}>
          {(['smtp', 'http', 'auto'] as const).map(mode =>
            <button type="button" key={mode} aria-pressed={draft.transport === mode}
              onClick={() => { if (mode !== draft.transport) update({ transport: mode, password: '', key: '' }) }}>
              {mode === 'smtp' ? t('SMTP 邮箱') : mode === 'http' ? 'HTTP API' : t('自动')}
            </button>)}
        </div>
        {managed && <p className="ln-admin-wide">{t('发信设置由服务器管理，只能在这里查看')}</p>}
        {draft.transport === 'auto' && <small className="ln-admin-wide">{t('先用 SMTP 发送，失败后改用 HTTP API')}</small>}
        <label className="ln-field ln-admin-wide"><span>{t('发件人')}</span>
          <input required value={draft.from} placeholder="LOOM <mail@example.com>" onChange={e => update({ from: e.target.value })}/>
        </label>
        {smtp && <>
          <label className="ln-field ln-admin-wide"><span>{t('SMTP 服务器')}</span>
            <input value={draft.host} placeholder="smtp.example.com" required={!http || !!draft.user || !!draft.password}
              onChange={e => update({ host: e.target.value, password: '' })}/>
          </label>
          <label className="ln-field"><span>{t('加密方式')}</span>
            <select value={draft.security} onChange={e => {
              const security = e.target.value as Security
              update({ security, port: security === 'ssl' ? '465' : '587', password: '' })
            }}>
              <option value="starttls">STARTTLS</option><option value="ssl">SSL / TLS</option>
            </select>
          </label>
          <label className="ln-field"><span>{t('端口')}</span>
            <input type="number" min="1" max="65535" required={!!draft.host} value={draft.port}
              onChange={e => update({ port: e.target.value, password: '' })}/>
          </label>
          <label className="ln-field"><span>{t('用户名')}</span>
            <input autoComplete="off" value={draft.user} required={!!draft.password}
              onChange={e => update({ user: e.target.value, password: '' })}/>
          </label>
          <label className="ln-field"><span>{t('密码或授权码')}</span>
            <input type="password" autoComplete="new-password" value={draft.password}
              required={!!draft.user.trim() && !keepPassword} placeholder={keepPassword ? t('留空则不更改') : ''}
              onChange={e => update({ password: e.target.value })}/>
          </label>
        </>}
        {http && <>
          <label className="ln-field ln-admin-wide"><span>{t('API 地址')}</span>
            <input type="url" placeholder="https://api.example.com/emails" value={draft.url} required={!smtp || !draft.host.trim() || !!draft.key}
              onChange={e => update({ url: e.target.value, key: '' })}/>
          </label>
          <label className="ln-field ln-admin-wide"><span>{t('API 密钥')}</span>
            <input type="password" autoComplete="new-password" value={draft.key}
              required={!!draft.url.trim() && !keepKey} placeholder={keepKey ? t('留空则不更改') : ''}
              onChange={e => update({ key: e.target.value })}/>
          </label>
        </>}
        {!managed && <footer className="ln-form-actions ln-admin-wide">
          {message === '已保存' && <small role="status">{t(message)}</small>}
          <button className="ln-action is-primary" type="submit" disabled={!dirty}>{busy === 'save' ? t('正在保存…') : t('保存发信设置')}</button>
        </footer>}
      </fieldset>
      {(!ready || !port.testMail) && <small>{!port.testMail ? t('暂不支持发送测试邮件')
        : dirty || saved.source === 'none' ? t('先保存发信配置后再测试')
          : !saved.originReady ? t('请先在服务器上设置公开访问地址') : t('发信服务尚未启用')}</small>}
    </form>
    {ready && port.testMail && <form className="ln-settings-rows ln-settings-inset ln-admin-panel ln-admin-test"
      onSubmit={event => { event.preventDefault(); void send() }}>
      <label className="ln-field"><span>{t('收件邮箱')}</span>
        <input type="email" autoComplete="email" required value={recipient} disabled={!!busy}
          onChange={e => { setRecipient(e.target.value); setMessage(''); setError('') }}/>
      </label>
      <button type="submit" className="ln-action" disabled={!!busy}>
        {busy === 'test' ? t('正在发送…') : t('发一封测试邮件')}</button>
      {message && message !== '已保存' && <p className="ln-admin-wide" role="status">{t(message)}</p>}
    </form>}
    {error && <FormMessage error>{t(error)}</FormMessage>}
  </>
}
