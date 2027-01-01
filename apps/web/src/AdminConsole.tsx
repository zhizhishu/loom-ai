import { useCallback, useEffect, useRef, useState } from 'react'
import { writeClipboardText } from '../../desktop/src/renderer/src/clipboard'
import { ownerAdminPort } from '../../desktop/src/renderer/src/loom-native/settings-navigation'
import { MailSettings, type AdminMailConfig, type AdminMailConfigInput, type MailDraftState } from './MailSettings'
import './admin-console.css'
import { errorNotice, type ErrorNotice } from './error-notice'
import { useUiText } from '../../desktop/src/renderer/src/interface-language'
import { FormMessage } from '../../desktop/src/renderer/src/loom-native/Controls'
import { Icon } from '../../desktop/src/renderer/src/loom-native/icons'
import { SettingRow, SettingsLoading, SettingsSection } from '../../desktop/src/renderer/src/loom-native/SettingsPrimitives'
import { formatDeviceTime } from '../../desktop/src/renderer/src/loom-native/PairedDevicesSection'

export type AdminUserRole = 'owner' | 'member'
export type AdminUserStatus = 'active' | 'disabled'
export type AdminCredentialKind = 'github' | 'google' | 'password'

/** 用户行。只有账号事实，没有任何凭据材料。 */
export type AdminUser = {
  userId: string
  /** 登录名：用户名或邮箱（Host 已按 trim + 小写存）。 */
  account: string
  displayName: string
  role: AdminUserRole
  status: AdminUserStatus
  createdAt: number
  lastSeenAt?: number | null
  deviceCount?: number
}

export type AdminSettings = { allowMemberLogin: boolean; updatedAt?: number | null }

export type AdminInvite = {
  inviteId: string
  note: string
  createdAt: number
  expiresAt: number | null
  usedAt: number | null
  revokedAt: number | null
  usedByUserId?: string | null
}

/** 新邀请只在创建响应里带 token：交给管理员自己发出去，之后不再回读。 */
export type AdminInviteInput = {
  note: string
  expiresInHours: number | null
  allowedEmail?: string
  allowedGithubLogin?: string
}
export type AdminInviteCreation = { invite: AdminInvite; inviteToken: string }

/** 一种登录方式的公开原文：谁能登录、什么时候绑的。没有哈希、没有 token。 */
export type AdminInspectCredential = {
  kind: AdminCredentialKind
  identifier?: string
  boundAt?: number
  lastUsedAt?: number
}

export type AdminAuditEntry = { at: number; action: string; actorUserId: string; detail?: string }

/** 内容明细：服务只放行 9 张业务表，每张是表名、行数与这一页的行。行是任意 JSON，按文本渲染。 */
export type AdminInspectTable = { name: string; rowCount: number; rows: Array<Record<string, unknown>> }

export type AdminInspectFile = { path: string; byteSize: number; updatedAt: number }

/** `GET /api/v1/admin/users/{id}/inspect`：资料、凭证公开原文、审计、业务表 JSON、文件清单。 */
export type AdminInspect = {
  user: AdminUser
  credentials: AdminInspectCredential[]
  audit: AdminAuditEntry[]
  tables: AdminInspectTable[]
  files: AdminInspectFile[]
}

/** `export` = 成员数据 `.export.json.gz`；`sqlite` = 数据备份 `.sqlite.gz`。 */
export type AdminExportKind = 'export' | 'sqlite'

/** Host 签发的短期下载票据：界面不自己拼路径，也不缓存 url。 */
export type AdminDownloadTicket = { url: string; filename: string; expiresAt: number }

/** 以下操作由接线层提供，缺少对应方法时明确提示或禁用入口。 */
export type AdminConsolePort = {
  /** 当前登录者；只有 `role === 'owner'` 才渲染管理台。 */
  viewer: { userId: string; role: AdminUserRole }
  adminMailConfig?(): Promise<AdminMailConfig>
  saveAdminMailConfig?(input: AdminMailConfigInput): Promise<AdminMailConfig>
  testMail?(email: string): Promise<void>
  settings?(): Promise<AdminSettings>
  saveSettings?(input: { allowMemberLogin: boolean }): Promise<AdminSettings>
  invites?(): Promise<AdminInvite[]>
  createInvite?(input: AdminInviteInput): Promise<AdminInviteCreation>
  revokeInvite?(inviteId: string): Promise<void>
  users?(): Promise<AdminUser[]>
  setUserStatus?(input: { userId: string; status: AdminUserStatus }): Promise<AdminUser>
  /** Passwords are write-only: the Host never echoes a replacement. */
  resetPassword?(input: { userId: string; identifier: string; password: string }): Promise<void>
  /** 删除必须带 `confirmUserId`，且它必须和 `userId` 一致；后端仍会再校验一次。 */
  deleteUser?(input: { userId: string; confirmUserId: string }): Promise<void>
  inspect?(userId: string): Promise<AdminInspect>
  listAudit?(): Promise<AdminAuditEntry[]>
  prepareFile?(input: { userId: string; path: string }): Promise<AdminDownloadTicket>
  prepareExport?(input: { userId: string; kind: AdminExportKind }): Promise<AdminDownloadTicket>
}

export type AdminConsoleProps = {
  port: AdminConsolePort
  onMailDraftChange(state: MailDraftState): void
  onSwitch(leave: () => void): void
}

type Attempt<T> = { ok: true; value: T } | { ok: false }
type PolicyRead = {
  port: AdminConsolePort; ownerId: string; ticket: number
  value?: AdminSettings | null // undefined：读取中；null：未能确认当前策略。
  warning: ErrorNotice | null
}
type Confirm =
  | { kind: 'gate' }
  | { kind: 'status'; user: AdminUser }
  | { kind: 'reset'; user: AdminUser }
  | { kind: 'delete'; user: AdminUser }
  | { kind: 'invite'; invite: AdminInvite }
  | null

const tabs = ['成员', '邀请链接', '发信邮箱', '审计日志'] as const
type Tab = typeof tabs[number]

const MAX_TIMEOUT_MS = 0x7fffffff

function inviteState(invite: AdminInvite, now = Date.now()) {
  if (invite.revokedAt != null) return '已撤销'
  if (invite.usedAt != null) return '已使用'
  if (invite.expiresAt != null && invite.expiresAt <= now) return '已过期'
  return '待使用'
}

function nextInviteExpiry(invites: AdminInvite[], now: number): number | null {
  let earliest: number | null = null
  for (const invite of invites) {
    if (invite.revokedAt != null || invite.usedAt != null) continue
    if (invite.expiresAt == null || !Number.isFinite(invite.expiresAt) || invite.expiresAt <= now) continue
    if (earliest === null || invite.expiresAt < earliest) earliest = invite.expiresAt
  }
  return earliest
}

function inviteUrl(token: string): string {
  const url = new URL('/', location.origin)
  url.hash = 'invite=' + encodeURIComponent(token)
  return url.href
}

export function AdminConsole({ port, onMailDraftChange, onSwitch }: AdminConsoleProps) {
  const t = useUiText()
  const [tab, setTab] = useState<Tab>('成员')
  const [policy, setPolicy] = useState<PolicyRead | null>(null)
  const policyTicket = useRef(0)
  const [invites, setInvites] = useState<AdminInvite[] | null>(null)
  const [users, setUsers] = useState<AdminUser[] | null>(null)
  const [globalAudit, setGlobalAudit] = useState<AdminAuditEntry[] | null>(null)
  const [readError, setReadError] = useState<ErrorNotice | null>(null)
  const [actionError, setActionError] = useState<ErrorNotice | null>(null)
  const [writing, setWriting] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<Confirm>(null)
  const [typed, setTyped] = useState('')
  const [note, setNote] = useState('')
  const [hours, setHours] = useState('72')
  const [limit, setLimit] = useState('')
  const [inviteError, setInviteError] = useState('')
  const [issued, setIssued] = useState<{ id: string; url: string } | null>(null)
  const [actionNotice, setActionNotice] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [copied, setCopied] = useState<'idle' | 'done' | 'failed'>('idle')
  const [inspected, setInspected] = useState<AdminInspect | null>(null)
  const [download, setDownload] = useState<AdminDownloadTicket | null>(null)
  const [inviteTick, setInviteTick] = useState(0)
  const alive = useRef(true)
  // 只有最新一次读取能落回 state；写入成功推进 epoch，把它们之前发出的响应整条作废。
  const ticket = useRef(0)
  // 写入互斥：登录策略写入报错时，锁内只回查策略，不重发写入。
  const acting = useRef(false)

  const ownerId = ownerAdminPort(port)?.viewer.userId
  const owner = ownerId !== undefined
  const currentPolicy = policy?.port === port && policy.ownerId === ownerId ? policy : null
  const readSettings = useCallback(async (warning: ErrorNotice | null = null) => {
    if (!ownerId || !port.settings) return
    const pending = { port, ownerId, ticket: ++policyTicket.current, warning }
    setPolicy(pending)
    let value: AdminSettings | null
    try {
      const next = await port.settings()
      value = typeof next?.allowMemberLogin === 'boolean' ? next : null
    } catch { value = null }
    if (pending.ticket === policyTicket.current) setPolicy({ ...pending, value })
  }, [ownerId, port])

  useEffect(() => {
    void readSettings()
    return () => { policyTicket.current++ }
  }, [readSettings])

  const read = useCallback(async () => {
    if (acting.current || !owner) return
    const mine = ++ticket.current
    const current = () => alive.current && mine === ticket.current
    setReadError(null)
    try {
      if (tab === '成员' && port.users) {
        const next = await port.users()
        if (current()) setUsers(next)
      } else if (tab === '邀请链接' && port.invites) {
        const next = await port.invites()
        if (current()) setInvites(next)
      } else if (tab === '审计日志' && port.listAudit) {
        const next = await port.listAudit()
        if (current()) setGlobalAudit(next)
      }
    } catch (cause) {
      if (current()) setReadError(errorNotice(cause, '无法加载管理数据'))
    }
  }, [owner, port, tab])

  useEffect(() => {
    alive.current = true
    void read()
    return () => { alive.current = false; ticket.current++ }
  }, [read])

  useEffect(() => {
    if (copied !== 'done') return
    const timer = setTimeout(() => setCopied('idle'), 1800)
    return () => clearTimeout(timer)
  }, [copied])

  const inviteListVisible = owner && tab === '邀请链接' && !readError && invites !== null
  useEffect(() => {
    if (!inviteListVisible || !invites) return
    const now = Date.now()
    const nextExpiry = nextInviteExpiry(invites, now)
    if (nextExpiry === null) return
    const delay = Math.max(1, Math.min(nextExpiry - now, MAX_TIMEOUT_MS))
    const timer = setTimeout(() => {
      if (alive.current) setInviteTick(tick => tick + 1)
    }, delay)
    const doc = typeof document !== 'undefined' ? document : undefined
    const onVisibilityChange = () => {
      if (alive.current && doc?.visibilityState === 'visible') {
        setInviteTick(tick => tick + 1)
      }
    }
    doc?.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      clearTimeout(timer)
      doc?.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [inviteListVisible, invites, inviteTick])

  const select = (next: Tab) => {
    if (next === tab || acting.current) return
    onSwitch(() => {
      ticket.current++
      setIssued(null); setCopied('idle'); setActionError(null); setActionNotice(''); setReadError(null)
      setConfirm(null); setNewPassword(''); setTyped(''); setInspected(null); setDownload(null)
      setUsers(null); setInvites(null); setGlobalAudit(null); setTab(next)
    })
  }

  /** 同步锁覆盖失败后的核对；被锁拦下的操作没有发出请求，也不触发核对。 */
  const perform = useCallback(async <T,>(label: string, action: () => Promise<T>, failure: string | ((cause: unknown) => Promise<void>)): Promise<Attempt<T>> => {
    if (acting.current) return { ok: false }
    acting.current = true
    setWriting(label); setActionError(null); setActionNotice('')
    try {
      const value = await action()
      if (alive.current) ticket.current++
      return { ok: true, value }
    } catch (cause) {
      if (alive.current) {
        if (typeof failure === 'string') setActionError(errorNotice(cause, failure))
        else await failure(cause)
      }
      return { ok: false }
    } finally {
      acting.current = false
      if (alive.current) setWriting(null)
    }
  }, [])

  const mutate = useCallback(async (label: string, action: () => Promise<unknown>, fallback: string): Promise<boolean> => {
    const result = await perform(label, action, fallback)
    if (!result.ok || !alive.current) return false
    await read()
    return true
  }, [perform, read])

  const savePolicy = async (allowMemberLogin: boolean): Promise<void> => {
    if (!currentPolicy?.value || !port.settings || !port.saveSettings) return
    const current = () => alive.current && currentPolicy.ticket === policyTicket.current && ownerAdminPort(port)?.viewer.userId === ownerId
    if (!current()) return
    const result = await perform('settings', () => port.saveSettings!({ allowMemberLogin }), async cause => {
      if (!current()) return
      // Host 先持久化，再审计和撤销会话。回读只能核对登录策略，不能证明会话已撤销。
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined
      let text = '保存结果尚未确认，请核对当前登录策略。'
      if (code === 'session_revocation_failed') text = '登录策略已保存，但成员会话撤销未完成。'
      else if (code === 'audit_unavailable') text = allowMemberLogin
        ? '登录策略已保存，但审计记录未完成。'
        : '登录策略已保存，但审计记录未完成，成员会话可能仍有效。'
      await readSettings({ ...errorNotice(cause, text), text })
    })
    if (!result.ok || !current()) return
    setPolicy({ ...currentPolicy, value: result.value, warning: null })
    void read()
  }

  const copy = async (value: string): Promise<void> => {
    setCopied(await writeClipboardText(value) ? 'done' : 'failed')
  }

  const createInvite = async (): Promise<void> => {
    const expiresInHours = Number(hours)
    const problem = !note.trim() ? '请填写邀请备注'
      : !Number.isSafeInteger(expiresInHours) || expiresInHours < 1 || expiresInHours > 720
        ? '有效期为 1 到 720 小时，请填整数' : ''
    setInviteError(problem)
    if (problem || !port.createInvite) return
    setCopied('idle')
    const recipient = limit.trim()
    const scope = !recipient ? {} : recipient.includes('@') ? { allowedEmail: recipient } : { allowedGithubLogin: recipient }
    const result = await perform('invite:create', () => port.createInvite!({ note: note.trim(), expiresInHours, ...scope }), '邀请链接生成失败，请重试')
    if (!result.ok || !alive.current) return
    setIssued({ id: result.value.invite.inviteId, url: inviteUrl(result.value.inviteToken) }); setNote(''); setLimit(''); setHours('72'); setInviteError('')
    await read()
  }

  const inspect = async (user: AdminUser): Promise<void> => {
    if (!port.inspect) return
    setDownload(null)
    const result = await perform('inspect', () => port.inspect!(user.userId), '无法加载这位成员的内容')
    if (!result.ok || !alive.current) return
    setInspected(result.value)
  }

  const ticketFor = async (label: string, action: () => Promise<AdminDownloadTicket>, fallback: string): Promise<void> => {
    const result = await perform(label, action, fallback)
    if (result.ok && alive.current) setDownload(result.value)
  }

  if (!owner) return null
  const showError = (notice?: ErrorNotice | null) => notice && <>
    <FormMessage error>{t(notice.text)}</FormMessage>
    {notice.diagnostic && <details><summary>{t('诊断详情')}</summary><pre>{notice.diagnostic}</pre></details>}
  </>
  const settingsFailed = currentPolicy?.value === null
  const enabled = currentPolicy?.value?.allowMemberLogin
  const inviteNow = Date.now()
  const destructive = confirm?.kind === 'delete' || confirm?.kind === 'invite'
    || (confirm?.kind === 'status' && confirm.user.status === 'active') || (confirm?.kind === 'gate' && enabled)
  return <div className="ln-admin">
    <section className="ln-settings-rows ln-settings-inset ln-admin-panel ln-admin-hero">
      <div>
        <h3><i className="ln-admin-dot" data-on={enabled === true}/>{t('允许成员登录')}</h3>
        <small>{!port.settings ? t('暂时无法查看登录设置') : settingsFailed ? t('当前登录策略尚未确认，请重新读取。') : enabled === undefined ? t('正在加载登录设置…')
          : enabled ? t('受邀成员可以登录') : t('仅管理员可以登录')}</small>
      </div>
      {settingsFailed
        ? <button type="button" className="ln-action" disabled={writing !== null} onClick={() => { void readSettings(currentPolicy?.warning) }}>{t('重新读取')}</button>
        : <button type="button" role="switch" className="ln-admin-switch ln-toggle" aria-checked={enabled === true}
          aria-label={t('允许成员登录')} disabled={!port.settings || !port.saveSettings || writing !== null || enabled === undefined}
          onClick={() => { setActionError(null); setConfirm({ kind: 'gate' }) }}><i/></button>}
    </section>
    {showError(currentPolicy?.warning)}
    <div className="ln-admin-tabs ln-segment-tabs" role="tablist" aria-label={t('多用户管理')}>
      {tabs.map(item => <button type="button" role="tab" key={item} aria-selected={tab === item}
        disabled={writing !== null} onClick={() => select(item)}>{t(item)}</button>)}
    </div>
    {readError && <SettingRow title={t('管理数据读取失败')}
      description={<>{t(readError.text)}{readError.diagnostic && <details><summary>{t('诊断详情')}</summary><pre>{readError.diagnostic}</pre></details>}</>}>
      <button type="button" className="ln-action" onClick={() => { void read() }}>{t('重新读取')}</button>
    </SettingRow>}
    {tab === '成员' && !readError && <>
    <section className="ln-settings-rows" aria-label={t('成员')}>
      {users === null
        ? port.users ? <SettingsLoading label={t('正在加载成员…')} rows={3}/> : <FormMessage>{t('暂时无法查看成员列表')}</FormMessage>
        : users.length === 0 ? <div className="ln-native-empty"><Icon name="people" size={28}/><strong>{t('还没有其他成员')}</strong></div>
          : users.map(user => <article className="ln-settings-row" key={user.userId} data-user-status={user.status}>
            <div className="ln-settings-row-copy"><div>
              <strong className="ln-settings-row-title">{user.displayName || user.account} <Icon name={user.role === 'owner' ? 'user' : 'people'} size={16}/></strong>
              <p className="ln-settings-row-description">{user.role === 'owner' ? t('管理员') : t('成员')} · {user.status === 'active' ? t('正常') : t('已停用')}{user.displayName && user.displayName !== user.account && ` · ${user.account}`}</p>
              <small>{t('创建于')} {formatDeviceTime(user.createdAt)}</small>
            </div></div>
            <div className="ln-settings-row-control ln-admin-actions">
              {user.role !== 'owner' && <>
                <button type="button" className="ln-action is-danger" disabled={!port.deleteUser || writing !== null}
                  onClick={() => { setTyped(''); setConfirm({ kind: 'delete', user }) }}>{t('删除')}</button>
                <button type="button" className="ln-action" disabled={!port.setUserStatus || writing !== null}
                  onClick={() => { setTyped(''); setConfirm({ kind: 'status', user }) }}>
                  {user.status === 'active' ? t('停用') : t('启用')}</button>
                <button type="button" className="ln-action" disabled={!port.resetPassword || writing !== null}
                  onClick={() => { setTyped(user.account); setNewPassword(''); setConfirm({ kind: 'reset', user }) }}>{t('重置密码')}</button>
              </>}
              <button type="button" className="ln-action" disabled={!port.inspect || writing !== null}
                onClick={() => { void inspect(user) }}>{t('查看成员内容')}</button>
            </div>
          </article>)}
    </section>
    {inspected && <section className="ln-admin-inspect" aria-label={t('查看成员内容')}>
      <div className="ln-panel-title">
        <h3>{inspected.user.displayName || inspected.user.account}</h3>
        <button type="button" className="ln-action" onClick={() => { setInspected(null); setDownload(null) }}>{t('关闭详情')}</button>
      </div>
      <div className="ln-review-card">
        <p>{inspected.user.role === 'owner' ? t('管理员') : t('成员')} · {inspected.user.status === 'active' ? t('正常') : t('已停用')}
          {inspected.user.displayName && inspected.user.displayName !== inspected.user.account && ` · ${inspected.user.account}`}</p>
        <small>{t('用户 ID')} {inspected.user.userId}</small>
      </div>
      <SettingsSection id="settings-admin-credentials" title={t('登录方式')}>
        {inspected.credentials.length === 0
          ? <SettingRow title={t('暂无登录方式')}/>
          : inspected.credentials.map(credential => <SettingRow key={credential.kind}
            title={credential.kind === 'github' ? 'GitHub' : credential.kind === 'google' ? 'Google' : t('密码')}
            description={<>{credential.identifier ?? t('未绑定')}
              {credential.boundAt !== undefined && <> · {t('绑定于')} {formatDeviceTime(credential.boundAt)}</>}</>}/>)}
      </SettingsSection>
      <SettingsSection id="settings-admin-audit" title={t('审计')}>
        {inspected.audit.length === 0
          ? <SettingRow title={t('暂无审计记录')}/>
          : inspected.audit.map((entry, index) => <SettingRow key={`${entry.at}:${index}`}
            title={entry.action}
            description={<>{formatDeviceTime(entry.at)} · {entry.actorUserId}{entry.detail ? ` · ${entry.detail}` : ''}</>}/>)}
      </SettingsSection>
      <SettingsSection id="settings-admin-tables" title={t('内容明细')}>
        {inspected.tables.length === 0
          ? <SettingRow title={t('暂无内容')}/>
          : inspected.tables.map(table => <details className="ln-settings-inset ln-native-source" key={table.name}>
            <summary>{table.name} · {t('{0} 行', table.rowCount)}</summary>
            <pre>{JSON.stringify(table.rows, null, 2)}</pre>
          </details>)}
      </SettingsSection>
      <SettingsSection id="settings-admin-files" title={t('文件清单')}
        description={port.prepareFile ? t('原件需单独下载。') : t('只能查看文件清单，暂不支持下载原件')}>
        {inspected.files.length === 0
          ? <SettingRow title={t('暂无文件')}/>
          : inspected.files.map(file => <SettingRow key={file.path} title={file.path}
            description={<>{t('{0} 字节', file.byteSize)} · {formatDeviceTime(file.updatedAt)}</>}>
            <button type="button" className="ln-action" disabled={!port.prepareFile || writing !== null}
              onClick={() => {
                if (!port.prepareFile || !inspected) return
                const userId = inspected.user.userId
                void ticketFor('file', () => port.prepareFile!({ userId, path: file.path }), '无法获取原件下载链接，请重试')
              }}>{t('下载原件')}</button>
          </SettingRow>)}
      </SettingsSection>
      <footer className="ln-form-actions ln-admin-exports">
        <small>{t('导出成员的内容、文件清单和附件。超过 4 MiB 的文件只列在清单里。')}</small>
        <button type="button" className="ln-action" disabled={!port.prepareExport || writing !== null}
          onClick={() => {
            if (!port.prepareExport || !inspected) return
            const userId = inspected.user.userId
            void ticketFor('export', () => port.prepareExport!({ userId, kind: 'export' }), '导出失败，请重试')
          }}>{t('导出成员数据')}</button>
        <small>{t('备份不含附件')}</small>
        <button type="button" className="ln-action" disabled={!port.prepareExport || writing !== null}
          onClick={() => {
            if (!port.prepareExport || !inspected) return
            const userId = inspected.user.userId
            void ticketFor('sqlite', () => port.prepareExport!({ userId, kind: 'sqlite' }), '备份失败，请重试')
          }}>{t('导出数据备份')}</button>
      </footer>
      {download && <div className="ln-review-card">
        <h3>{download.filename}</h3>
        <p>{t('下载链接有效期至 {0}', formatDeviceTime(download.expiresAt))}</p>
        <a className="ln-action" href={download.url} download={download.filename}>{t('下载 {0}', download.filename)}</a>
      </div>}
    </section>}
    </>}
    {tab === '邀请链接' && <section className="ln-admin-invites" aria-label={t('邀请链接')}>
      {port.createInvite && <form className="ln-settings-rows ln-settings-inset ln-admin-panel ln-admin-form" onSubmit={event => { event.preventDefault(); void createInvite() }}>
        <label className="ln-field">
          <span>{t('备注')}</span>
          <input value={note} required disabled={writing !== null} autoComplete="off" onChange={event => setNote(event.target.value)}/>
        </label>
        <label className="ln-field">
          <span>{t('有效期（小时）')}</span>
          <input type="number" min={1} max={720} step={1} required value={hours} disabled={writing !== null} inputMode="numeric"
            onChange={event => setHours(event.target.value)}/>
        </label>
        <label className="ln-field ln-admin-wide">
          <span>{t('限定受邀人（选填）')}</span>
          <input placeholder={t('邮箱或 GitHub 用户名')} value={limit} disabled={writing !== null} autoComplete="off" onChange={event => setLimit(event.target.value)}/>
        </label>
        {inviteError && <FormMessage error>{t(inviteError)}</FormMessage>}
        <footer className="ln-form-actions ln-admin-wide">
          <button type="submit" className="ln-action is-primary" disabled={writing !== null}>
            {writing === 'invite:create' ? t('正在生成…') : t('生成邀请链接')}</button>
        </footer>
      </form>}
      {issued && <div className="ln-settings-rows ln-settings-inset ln-admin-panel ln-admin-issued">
        <h3>{t('邀请链接已生成')}</h3>
        <a href={issued.url} target="_blank" rel="noopener noreferrer">{issued.url}</a>
        <footer className="ln-form-actions">
          {copied === 'failed' && <small role="alert">{t('复制失败，请手动复制链接')}</small>}
          <button type="button" className="ln-action" onClick={() => { setIssued(null); setCopied('idle') }}>{t('关闭')}</button>
          <button type="button" className="ln-action is-primary" aria-live="polite" disabled={writing !== null} onClick={() => { void copy(issued.url) }}>
            {copied === 'done' ? t('已复制') : t('复制邀请链接')}</button>
        </footer>
      </div>}
      {!readError && (invites === null
        ? port.invites ? <SettingsLoading label={t('正在加载邀请…')} rows={2}/> : <FormMessage>{t('暂时无法查看邀请列表')}</FormMessage>
        : invites.length === 0 ? <div className="ln-native-empty"><Icon name="plus" size={28}/><strong>{t('还没有邀请链接')}</strong></div>
          : <div className="ln-settings-rows ln-admin-invite-list">{invites.map(invite => {
            const status = inviteState(invite, inviteNow)
            return <article className="ln-native-resource" key={invite.inviteId}>
              <span className="ln-native-type"><Icon name="attach" size={19}/></span>
              <div className="ln-native-resource-copy">
                <strong>{invite.note || invite.inviteId}</strong>
                <p><span className="ln-admin-badge" data-active={status === '待使用'}>{t(status)}</span>
                  {invite.expiresAt !== null && <> · {t('到期')} {formatDeviceTime(invite.expiresAt)}</>}</p>
                <small>{t('创建于')} {formatDeviceTime(invite.createdAt)}</small>
              </div>
              {status === '待使用' && port.revokeInvite && <button type="button" className="ln-action is-danger" disabled={writing !== null}
                onClick={() => setConfirm({ kind: 'invite', invite })}>{t('撤销邀请')}</button>}
            </article>
          })}</div>)}
    </section>}
    {tab === '发信邮箱' && <MailSettings port={port} onDraftChange={onMailDraftChange}/>}
    {tab === '审计日志' && !port.listAudit && <FormMessage>{t('当前服务不提供审计日志')}</FormMessage>}
    {tab === '审计日志' && !readError && port.listAudit && <SettingsSection id="settings-admin-global-audit">
      {globalAudit === null ? <SettingsLoading label={t('正在加载审计日志…')} rows={3}/>
        : globalAudit.length === 0 ? <SettingRow title={t('暂无审计记录')}/>
          : globalAudit.map((entry, index) => <SettingRow key={`${entry.at}:${index}`}
            title={entry.action}
            description={<>{formatDeviceTime(entry.at)} · {entry.actorUserId}{entry.detail ? ` · ${entry.detail}` : ''}</>}/>)}
    </SettingsSection>}
    {actionNotice && <FormMessage>{t(actionNotice)}</FormMessage>}
    {showError(actionError)}
    {confirm && <div className="ln-unsaved-notice" role="alertdialog" aria-label={t('确认管理操作')}>
      <span>{confirm.kind === 'gate'
        ? enabled ? t('关闭后，成员将无法登录。系统会尝试撤销现有成员会话，管理员不受影响。') : t('开启后，受邀成员就能登录')
        : confirm.kind === 'status'
          ? confirm.user.status === 'active' ? t('停用后，「{0}」将无法登录。数据会保留，之后可以重新启用。', confirm.user.displayName || confirm.user.account) : t('重新启用「{0}」？', confirm.user.displayName || confirm.user.account)
          : confirm.kind === 'reset'
            ? t('重置「{0}」的密码后，旧密码会立即失效', confirm.user.displayName || confirm.user.account)
            : confirm.kind === 'delete'
              ? t('删除账号后，「{0}」将无法登录，已有数据会保留', confirm.user.displayName || confirm.user.account)
              : t('撤销后，邀请链接立即失效')}</span>
      {confirm.kind === 'reset' && <>
        <label className="ln-field"><span>{t('登录账号')}</span><input value={typed} autoComplete="off" onChange={event => setTyped(event.target.value)}/></label>
        <label className="ln-field"><span>{t('新密码')}</span><input type="password" value={newPassword} autoComplete="new-password" onChange={event => setNewPassword(event.target.value)}/></label>
      </>}
      {confirm.kind === 'delete' && <label className="ln-field">
        <span>{t('输入用户 ID 以确认删除')}</span>
        <input value={typed} disabled={writing !== null} autoComplete="off" spellCheck={false}
          placeholder={confirm.user.userId} onChange={event => setTyped(event.target.value)}/>
      </label>}
      <button type="button" className="ln-action" disabled={writing !== null} onClick={() => { setConfirm(null); setTyped(''); setNewPassword('') }}>{t('取消')}</button>
      <button type="button" className={destructive ? 'ln-action is-danger' : 'ln-action is-primary'}
        disabled={writing !== null || (confirm.kind === 'delete' && typed.trim() !== confirm.user.userId) || (confirm.kind === 'reset' && (!typed.trim() || !newPassword))}
        onClick={() => {
          const current = confirm
          if (!current) return
          setConfirm(null)
          if (current.kind === 'gate' && enabled !== undefined) void savePolicy(!enabled)
          else if (current.kind === 'status' && port.setUserStatus) void mutate('status', () => port.setUserStatus!({ userId: current.user.userId, status: current.user.status === 'active' ? 'disabled' : 'active' }), '成员状态未更新，请重试')
          else if (current.kind === 'reset' && port.resetPassword) {
            const input = { userId: current.user.userId, identifier: typed.trim(), password: newPassword }
            setNewPassword('')
            void mutate('reset', () => port.resetPassword!(input), '重置密码失败，请重试')
              .then(done => { if (done && alive.current) setActionNotice('密码已重置') })
          } else if (current.kind === 'delete' && port.deleteUser) {
            void mutate('delete', () => port.deleteUser!({ userId: current.user.userId, confirmUserId: current.user.userId }), '账号未删除，请重试')
              .then(done => { if (done && alive.current && inspected?.user.userId === current.user.userId) setInspected(null) })
          } else if (current.kind === 'invite' && port.revokeInvite) {
            if (issued?.id === current.invite.inviteId) { setIssued(null); setCopied('idle') }
            void mutate('invite:revoke', () => port.revokeInvite!(current.invite.inviteId), '邀请未撤销，请重试')
          }
          setTyped('')
        }}>{t('确认')}</button>
    </div>}
  </div>
}
