import { useCallback, useEffect, useRef, useState } from 'react'
import { authMailError, useAuthMailText } from './auth-mail-copy'
import { errorNotice, type ErrorNotice } from './error-notice'
import { useUiText } from '../../desktop/src/renderer/src/interface-language'
import { FormMessage } from '../../desktop/src/renderer/src/loom-native/Controls'
import { Icon } from '../../desktop/src/renderer/src/loom-native/icons'
import { SettingRow, SettingsLoading, SettingsSection } from '../../desktop/src/renderer/src/loom-native/SettingsPrimitives'
import { formatDeviceTime } from '../../desktop/src/renderer/src/loom-native/PairedDevicesSection'

/* 用户与权限（Owner 专用）：成员、邀请、登录总闸、测试邮件、审计与成员内容/导出。
 *
 * 页面顺序：先名册（成员列表与选中成员的内容检查），再邀请，最后是实例级的登录总闸、
 * 测试邮件与审计日志。页面 h1 是「用户与权限」，这里的每个分区只画 h2。
 *
 * 两条边界是这个文件的全部纪律：
 *   1. 读与写都只走注入的 `AdminConsolePort`（`/api/v1/admin/*`）。本文件不发路由、不拼凭据、
 *      不猜权限；非 owner 时整块不渲染，但那只是少画入口——每个动作的后端校验由服务负责，
 *      403/404 一律当失败说清楚，不改成“空列表”糊过去。
 *   2. 显示的都是服务的投影：不显示登录密码哈希、会话令牌、OAuth token（端口类型里根本没有
 *      这些字段），检查面板只画公开原文；表格 JSON 与文件正文一律按文本渲染，不使用
 *      `dangerouslySetInnerHTML`，用户的 HTML 只会作为字面字符出现，不会被浏览器执行。
 *
 * 一次性机密（新邀请 token、重置后的临时密码）只活在 `issued` 这一个状态里：关卡片、建下一个、
 * 离开分区或卸载就消失；不写 localStorage/sessionStorage、不进 URL、不打日志。
 */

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

/** 实例总闸：`allowMemberLogin=false` 时普通成员不能登录（默认就是关的）。 */
export type AdminSettings = { allowMemberLogin: boolean; updatedAt?: number | null }

export type AdminInvite = {
  inviteId: string
  note: string
  createdAt: number
  expiresAt: number | null
  usedAt: number | null
  usedByUserId?: string | null
}

/** 新邀请只在创建响应里带 token：交给管理员自己发出去，之后不再回读。 */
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

/**
 * 全部由接线层实现。缺哪个方法，那一段就明确写“这个实例没有提供”，而不是画一个点了必然失败的按钮。
 */
export type AdminConsolePort = {
  /** 当前登录者；只有 `role === 'owner'` 才渲染管理台。 */
  viewer: { userId: string; role: AdminUserRole }
  testMail?(email: string): Promise<void>
  settings?(): Promise<AdminSettings>
  saveSettings?(input: { allowMemberLogin: boolean }): Promise<AdminSettings>
  invites?(): Promise<AdminInvite[]>
  createInvite?(input: { note: string; expiresInHours: number | null }): Promise<AdminInviteCreation>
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

export type AdminConsoleProps = { port: AdminConsolePort }

type Attempt<T> = { ok: true; value: T } | { ok: false }
type Confirm =
  | { kind: 'gate' }
  | { kind: 'status'; user: AdminUser }
  | { kind: 'reset'; user: AdminUser }
  | { kind: 'delete'; user: AdminUser }
  | { kind: 'invite'; invite: AdminInvite }
  | null

const DATA_ACCESS = '管理员可查看成员内容、下载原件和导出数据，停用会保留数据。'
const EXPORT_SCOPE = '导出的成员数据与完整文件清单是同一个归档；小文件直接内联，大文件只列清单、需要另外下载原件。它不是包含全部附件的完整备份。'
const HOUR_LIMIT = 8760

function inviteProblem(note: string, hours: string, emptyNote: string, badHours: string): string {
  if (!note.trim()) return emptyNote
  if (!hours.trim()) return ''
  const value = Number(hours)
  return Number.isSafeInteger(value) && value >= 1 && value <= HOUR_LIMIT ? '' : badHours
}

export function AdminConsole({ port }: AdminConsoleProps) {
  const t = useUiText()
  const mailText = useAuthMailText()
  const [mailEmail, setMailEmail] = useState('')
  const [mailResult, setMailResult] = useState('')
  const [settings, setSettings] = useState<AdminSettings | null>(null)
  const [invites, setInvites] = useState<AdminInvite[] | null>(null)
  const [users, setUsers] = useState<AdminUser[] | null>(null)
  const [globalAudit, setGlobalAudit] = useState<AdminAuditEntry[] | null>(null)
  const [readError, setReadError] = useState<ErrorNotice | null>(null)
  const [actionError, setActionError] = useState<ErrorNotice | null>(null)
  const [writing, setWriting] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<Confirm>(null)
  const [typed, setTyped] = useState('')
  const [note, setNote] = useState('')
  const [hours, setHours] = useState('')
  const [inviteError, setInviteError] = useState('')
  const [issued, setIssued] = useState<AdminInviteCreation | null>(null)
  const [newPassword, setNewPassword] = useState('')
  const [copied, setCopied] = useState<'idle' | 'done' | 'failed'>('idle')
  const [inspected, setInspected] = useState<AdminInspect | null>(null)
  const [download, setDownload] = useState<AdminDownloadTicket | null>(null)
  const alive = useRef(true)
  // 只有最新一次读取能落回 state；写入成功推进 epoch，把它们之前发出的响应整条作废。
  const ticket = useRef(0)
  // 写入互斥：一次只发一条 Host 写入，写的时候也不再发新的读取。
  const acting = useRef(false)

  const owner = port.viewer.role === 'owner'

  const read = useCallback(async () => {
    if (acting.current || !owner) return
    const mine = ++ticket.current
    try {
      const [nextSettings, nextInvites, nextUsers, nextAudit] = await Promise.all([
        port.settings ? port.settings() : Promise.resolve(null),
        port.invites ? port.invites() : Promise.resolve(null),
        port.users ? port.users() : Promise.resolve(null),
        port.listAudit ? port.listAudit() : Promise.resolve(null)
      ])
      if (!alive.current || mine !== ticket.current) return
      setReadError(null)
      if (nextSettings) setSettings(nextSettings)
      if (nextInvites) setInvites(nextInvites)
      if (nextUsers) setUsers(nextUsers)
      if (nextAudit) setGlobalAudit(nextAudit)
    } catch (cause) {
      if (!alive.current || mine !== ticket.current) return
      setReadError(errorNotice(cause, '读取管理数据失败。'))
    }
  }, [owner, port])

  useEffect(() => {
    alive.current = true
    void read()
    return () => { alive.current = false }
  }, [read])

  /** 一次写入：失败只报失败，成功由调用方决定要不要重读。`ok:false` 与“真的返回了 null”可区分。 */
  const perform = useCallback(async <T,>(label: string, action: () => Promise<T>, fallback: string): Promise<Attempt<T>> => {
    if (acting.current) return { ok: false }
    acting.current = true
    setWriting(label); setActionError(null)
    try {
      const value = await action()
      if (alive.current) ticket.current++
      return { ok: true, value }
    } catch (cause) {
      if (alive.current) setActionError(errorNotice(cause, fallback))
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

  const copy = async (value: string): Promise<void> => {
    try { await navigator.clipboard.writeText(value); setCopied('done') }
    catch { setCopied('failed') }
  }

  const createInvite = async (): Promise<void> => {
    const problem = inviteProblem(note, hours, '请填写备注，方便之后认出这个邀请。', `有效时长请填 1 到 ${HOUR_LIMIT} 之间的整数小时，或留空表示不过期。`)
    setInviteError(problem)
    if (problem || !port.createInvite) return
    const parsed = hours.trim() ? Number(hours) : null
    const result = await perform('invite:create', () => port.createInvite!({ note: note.trim(), expiresInHours: parsed }), '邀请没有创建成功，请重试。')
    if (!result.ok || !alive.current) return
    setIssued(result.value); setCopied('idle'); setNote(''); setHours(''); setInviteError('')
    await read()
  }

  const inspect = async (user: AdminUser): Promise<void> => {
    if (!port.inspect) return
    setDownload(null)
    const result = await perform('inspect', () => port.inspect!(user.userId), '读取这个成员的内容失败。')
    if (!result.ok || !alive.current) return
    setInspected(result.value)
  }

  const ticketFor = async (label: string, action: () => Promise<AdminDownloadTicket>, fallback: string): Promise<void> => {
    const result = await perform(label, action, fallback)
    if (result.ok && alive.current) setDownload(result.value)
  }

  if (!owner) return null

  const closed = settings ? !settings.allowMemberLogin : null
  return <>
    <section className="ln-settings-block" aria-label={t('用户')}>
      <div className="ln-panel-title">
        <div><h3>{t('用户')}</h3><small>{t('停用保留数据；删除是不可逆的，需要输入用户 ID 确认。')}</small></div>
      </div>
      {users === null
        ? port.users ? <SettingsLoading label={t('正在读取用户…')} rows={3}/> : <FormMessage>{t('这个实例没有提供用户列表。')}</FormMessage>
        : users.length === 0 ? <div className="ln-native-empty"><Icon name="people" size={28}/><strong>{t('还没有其他用户。')}</strong></div>
          : users.map(user => <article className="ln-native-resource" key={user.userId} data-user-status={user.status}>
            <span className="ln-native-type"><Icon name={user.role === 'owner' ? 'user' : 'people'} size={19}/></span>
            <div className="ln-native-resource-copy">
              <strong>{user.displayName || user.account}</strong>
              <p>{user.role === 'owner' ? t('管理员') : t('成员')} · {user.status === 'active' ? t('正常') : t('已停用')} · {user.account}</p>
              <small>{t('创建于')} {formatDeviceTime(user.createdAt)}</small>
            </div>
            <button type="button" className="ln-action" disabled={!port.inspect || writing !== null}
              onClick={() => { void inspect(user) }}>{t('查看成员内容')}</button>
            {user.role !== 'owner' && <>
              <button type="button" className="ln-action" disabled={!port.setUserStatus || writing !== null}
                onClick={() => { setTyped(''); setConfirm({ kind: 'status', user }) }}>
                {user.status === 'active' ? t('停用') : t('启用')}</button>
              <button type="button" className="ln-action" disabled={!port.resetPassword || writing !== null}
                onClick={() => { setTyped(user.account); setNewPassword(''); setConfirm({ kind: 'reset', user }) }}>{t('重置密码')}</button>
              <button type="button" className="ln-action is-danger" disabled={!port.deleteUser || writing !== null}
                onClick={() => { setTyped(''); setConfirm({ kind: 'delete', user }) }}>{t('删除')}</button>
            </>}
          </article>)}
    </section>
    {inspected && <section className="ln-settings-block" aria-label={t('查看成员内容')}>
      <div className="ln-panel-title">
        <div><h3>{t('查看成员内容')}</h3><small>{t('只读；这里没有登录密码哈希、会话令牌或第三方 token。')}</small></div>
        <button type="button" className="ln-action" onClick={() => { setInspected(null); setDownload(null) }}>{t('关闭检查')}</button>
      </div>
      <div className="ln-review-card">
        <h3>{inspected.user.displayName || inspected.user.account}</h3>
        <p>{inspected.user.role === 'owner' ? t('管理员') : t('成员')} · {inspected.user.status === 'active' ? t('正常') : t('已停用')} · {inspected.user.account}</p>
        <small>{t('用户 ID')} {inspected.user.userId}</small>
      </div>
      <SettingsSection id="settings-admin-credentials" title={t('登录方式')}>
        {inspected.credentials.length === 0
          ? <SettingRow title={t('没有可显示的登录方式。')}/>
          : inspected.credentials.map(credential => <SettingRow key={credential.kind}
            title={credential.kind === 'github' ? 'GitHub' : credential.kind === 'google' ? 'Google' : t('密码')}
            description={<>{credential.identifier ?? t('未绑定')}
              {credential.boundAt !== undefined && <> · {t('绑定于')} {formatDeviceTime(credential.boundAt)}</>}</>}/>)}
      </SettingsSection>
      <SettingsSection id="settings-admin-audit" title={t('审计')}>
        {inspected.audit.length === 0
          ? <SettingRow title={t('没有审计记录。')}/>
          : inspected.audit.map((entry, index) => <SettingRow key={`${entry.at}:${index}`}
            title={entry.action}
            description={<>{formatDeviceTime(entry.at)} · {entry.actorUserId}{entry.detail ? ` · ${entry.detail}` : ''}</>}/>)}
      </SettingsSection>
      <SettingsSection id="settings-admin-tables" title={t('内容明细')}
        description={t('只包含这个成员的 9 张业务表原始行，按文本显示；不包含登录凭据、登录会话和推理原文。')}>
        {inspected.tables.length === 0
          ? <SettingRow title={t('没有可显示的内容明细。')}/>
          : inspected.tables.map(table => <details className="ln-review-card" key={table.name}>
            <summary>{table.name} · {t('{0} 行', table.rowCount)}</summary>
            <pre>{JSON.stringify(table.rows, null, 2)}</pre>
          </details>)}
      </SettingsSection>
      <SettingsSection id="settings-admin-files" title={t('文件清单')}
        description={port.prepareFile ? t('清单只列路径与大小；原件要单独下载。') : t('这个实例没有提供原件下载，这里只列清单。')}>
        {inspected.files.length === 0
          ? <SettingRow title={t('没有登记的文件。')}/>
          : inspected.files.map(file => <SettingRow key={file.path} title={file.path}
            description={<>{t('{0} 字节', file.byteSize)} · {formatDeviceTime(file.updatedAt)}</>}>
            <button type="button" className="ln-action" disabled={!port.prepareFile || writing !== null}
              onClick={() => {
                if (!port.prepareFile || !inspected) return
                const userId = inspected.user.userId
                void ticketFor('file', () => port.prepareFile!({ userId, path: file.path }), '原件下载地址没有准备好，请重试。')
              }}>{t('下载原件')}</button>
          </SettingRow>)}
      </SettingsSection>
      <footer className="ln-form-actions">
        <small>{t('导出覆盖这个成员的内容、文件清单和可内联的附件；超过 4 MiB 的文件只列在清单里。')}</small>
        <button type="button" className="ln-action" disabled={!port.prepareExport || writing !== null}
          onClick={() => {
            if (!port.prepareExport || !inspected) return
            const userId = inspected.user.userId
            void ticketFor('export', () => port.prepareExport!({ userId, kind: 'export' }), '导出没有准备好，请重试。')
          }}>{t('导出成员数据')}</button>
        <small>{t('数据备份不含附件。')}</small>
        <button type="button" className="ln-action" disabled={!port.prepareExport || writing !== null}
          onClick={() => {
            if (!port.prepareExport || !inspected) return
            const userId = inspected.user.userId
            void ticketFor('sqlite', () => port.prepareExport!({ userId, kind: 'sqlite' }), '数据备份没有准备好，请重试。')
          }}>{t('导出数据备份')}</button>
      </footer>
      {download && <div className="ln-review-card">
        <h3>{download.filename}</h3>
        <p>{t('下载地址在 {0} 前有效。', formatDeviceTime(download.expiresAt))}</p>
        <a className="ln-action" href={download.url} download={download.filename}>{t('下载 {0}', download.filename)}</a>
      </div>}
    </section>}
    <section className="ln-settings-block" aria-label={t('邀请')}>
      <div className="ln-panel-title">
        <div><h3>{t('邀请')}</h3><small>{t('没有公开注册：新成员只能凭邀请链接注册。')}</small></div>
      </div>
      {port.createInvite
        ? <form onSubmit={event => { event.preventDefault(); void createInvite() }}>
          <label className="ln-field">
            <span>{t('备注')}</span>
            <input value={note} disabled={writing !== null} autoComplete="off"
              onChange={event => setNote(event.target.value)}/>
          </label>
          <label className="ln-field">
            <span>{t('有效时长（小时，留空表示不过期）')}</span>
            <input value={hours} disabled={writing !== null} autoComplete="off" inputMode="numeric"
              onChange={event => setHours(event.target.value)}/>
          </label>
          {inviteError && <FormMessage error>{t(inviteError)}</FormMessage>}
          <footer className="ln-form-actions">
            <button type="submit" className="ln-action is-primary" disabled={writing !== null}>
              {writing === 'invite:create' ? t('正在生成…') : t('生成邀请')}</button>
          </footer>
        </form>
        : <FormMessage>{t('这个实例没有提供邀请创建。')}</FormMessage>}
      {issued && <div className="ln-review-card">
        <h3>{t('这个邀请只显示一次')}</h3>
        <p>{t('把下面这段邀请 token 交给受邀的人；它不会再出现在列表里。')}</p>
        <pre>{issued.inviteToken}</pre>
        <footer className="ln-form-actions">
          <small>{copied === 'done' ? t('已复制') : copied === 'failed' ? t('复制失败，请手动选中') : ''}</small>
          <button type="button" className="ln-action" onClick={() => { void copy(issued.inviteToken) }}>{t('复制邀请 token')}</button>
          <button type="button" className="ln-action" onClick={() => { setIssued(null); setCopied('idle') }}>{t('收起')}</button>
        </footer>
      </div>}
      {invites === null
        ? port.invites ? <SettingsLoading label={t('正在读取邀请…')} rows={2}/> : <FormMessage>{t('这个实例没有提供邀请列表。')}</FormMessage>
        : invites.length === 0 ? <div className="ln-native-empty"><Icon name="plus" size={28}/><strong>{t('还没有邀请。')}</strong></div>
          : invites.map(invite => <article className="ln-native-resource" key={invite.inviteId}>
            <span className="ln-native-type"><Icon name="attach" size={19}/></span>
            <div className="ln-native-resource-copy">
              <strong>{invite.note || invite.inviteId}</strong>
              <p>{invite.usedAt !== null ? t('已使用') : invite.expiresAt !== null && invite.expiresAt <= Date.now() ? t('已过期') : t('未使用')}
                {invite.expiresAt !== null && <> · {t('到期')} {formatDeviceTime(invite.expiresAt)}</>}</p>
              <small>{t('创建于')} {formatDeviceTime(invite.createdAt)}</small>
            </div>
            <button type="button" className="ln-action" disabled={!port.revokeInvite || writing !== null}
              onClick={() => { setTyped(''); setConfirm({ kind: 'invite', invite }) }}>{t('撤销邀请')}</button>
          </article>)}
    </section>
    <SettingsSection id="settings-admin-scope" title={t('成员登录')} description={t(DATA_ACCESS)}>
      {readError
        ? <SettingRow title={t('管理数据读取失败')}
          description={<>{t(readError.text)}{readError.diagnostic && <details><summary>{t('诊断详情')}</summary><pre>{readError.diagnostic}</pre></details>}</>}>
          <button type="button" className="ln-action" onClick={() => { void read() }}>{t('重新读取')}</button>
        </SettingRow>
        : <>
          <SettingRow title={t('允许成员登录')}
            description={closed === null ? t('还没有读到总闸状态。')
              : closed ? t('现在是闭关状态：普通成员不能登录，管理员仍可登录。') : t('成员可以用邀请注册的账号登录。')}>
            {port.saveSettings
              ? <button type="button" className="ln-action" disabled={writing !== null || closed === null}
                onClick={() => { setTyped(''); setActionError(null); setConfirm({ kind: 'gate' }) }}>
                {closed ? t('开启成员登录') : t('关闭成员登录')}</button>
              : <span className="ln-settings-value">{t('这个实例没有提供总闸开关')}</span>}
          </SettingRow>
          <SettingRow title={t('数据可访问范围')} description={t(EXPORT_SCOPE)}/>
        </>}
    </SettingsSection>
    {port.testMail && <SettingsSection id="settings-admin-mail" title={mailText('发一封测试邮件')}>
      <form onSubmit={event => {
        event.preventDefault()
        setMailResult('')
        void perform('mail:test', async () => {
          try { await port.testMail!(mailEmail.trim()) }
          catch (cause) { throw new Error(mailText(authMailError(cause))) }
        }, mailText('请求未完成，请稍后重试。')).then(result => {
          if (result.ok && alive.current) setMailResult('测试邮件已由发信服务接受；请检查收件箱。')
        })
      }} aria-busy={writing === 'mail:test'}>
        <label className="ln-field"><span>{mailText('测试收件邮箱')}</span>
          <input type="email" autoComplete="email" required value={mailEmail} disabled={writing !== null}
            onChange={event => setMailEmail(event.target.value)}/></label>
        <button type="submit" className="ln-action" disabled={writing !== null}>
          {mailText(writing === 'mail:test' ? '正在提交…' : '发一封测试邮件')}</button>
        {mailResult && <p role="status">{mailText(mailResult)}</p>}
      </form>
    </SettingsSection>}
    {port.listAudit && <SettingsSection id="settings-admin-global-audit" title={t('审计日志')}>
      {globalAudit === null ? <SettingsLoading label={t('正在读取审计日志…')} rows={3}/>
        : globalAudit.length === 0 ? <SettingRow title={t('没有审计记录。')}/>
          : globalAudit.map((entry, index) => <SettingRow key={`${entry.at}:${index}`}
            title={entry.action}
            description={<>{formatDeviceTime(entry.at)} · {entry.actorUserId}{entry.detail ? ` · ${entry.detail}` : ''}</>}/>)}
    </SettingsSection>}
    {actionError && <>
      <FormMessage error>{t(actionError.text)}</FormMessage>
      {actionError.diagnostic && <details><summary>{t('诊断详情')}</summary><pre>{actionError.diagnostic}</pre></details>}
    </>}
    {confirm && <div className="ln-unsaved-notice" role="alertdialog" aria-label={t('确认管理操作')}>
      <span>{confirm.kind === 'gate'
        ? t('关闭后普通成员立刻不能登录；管理员不受影响。已登录的成员会话由后端按总闸裁决。')
        : confirm.kind === 'status'
          ? confirm.user.status === 'active' ? t('停用「{0}」后 Ta 不能登录，数据保留，可以再启用。', confirm.user.displayName || confirm.user.account) : t('重新启用「{0}」？', confirm.user.displayName || confirm.user.account)
          : confirm.kind === 'reset'
            ? t('为「{0}」设置新的登录密码。旧密码将失效。', confirm.user.displayName || confirm.user.account)
            : confirm.kind === 'delete'
              ? t('删除「{0}」的账号会撤销其登录权限，业务数据保留。输入用户 ID 以确认。', confirm.user.displayName || confirm.user.account)
              : t('撤销这个邀请后，链接立刻失效。')}</span>
      {confirm.kind === 'reset' && <>
        <label>{t('登录账号')}<input value={typed} autoComplete="off" onChange={event => setTyped(event.target.value)}/></label>
        <label>{t('新密码')}<input type="password" value={newPassword} autoComplete="new-password" onChange={event => setNewPassword(event.target.value)}/></label>
      </>}
      {confirm.kind === 'delete' && <label className="ln-field">
        <span>{t('输入用户 ID 以确认删除')}</span>
        <input value={typed} disabled={writing !== null} autoComplete="off" spellCheck={false}
          placeholder={confirm.user.userId} onChange={event => setTyped(event.target.value)}/>
      </label>}
      <button type="button" disabled={writing !== null} onClick={() => { setConfirm(null); setTyped(''); setNewPassword('') }}>{t('取消')}</button>
      <button type="button" disabled={writing !== null || (confirm.kind === 'delete' && typed.trim() !== confirm.user.userId) || (confirm.kind === 'reset' && (!typed.trim() || !newPassword))}
        onClick={() => {
          const current = confirm
          if (!current) return
          setConfirm(null)
          if (current.kind === 'gate' && port.saveSettings) void mutate('settings', () => port.saveSettings!({ allowMemberLogin: !(settings?.allowMemberLogin ?? false) }), '总闸没有切换成功，请重试。')
          else if (current.kind === 'status' && port.setUserStatus) void mutate('status', () => port.setUserStatus!({ userId: current.user.userId, status: current.user.status === 'active' ? 'disabled' : 'active' }), '用户状态没有改成功，请重试。')
          else if (current.kind === 'reset' && port.resetPassword) {
            const input = { userId: current.user.userId, identifier: typed.trim(), password: newPassword }
            setNewPassword('')
            void mutate('reset', () => port.resetPassword!(input), '密码没有重置成功，请重试。')
          } else if (current.kind === 'delete' && port.deleteUser) {
            void mutate('delete', () => port.deleteUser!({ userId: current.user.userId, confirmUserId: current.user.userId }), '删除没有完成，请重试。')
              .then(done => { if (done && alive.current && inspected?.user.userId === current.user.userId) setInspected(null) })
          } else if (current.kind === 'invite' && port.revokeInvite) void mutate('invite:revoke', () => port.revokeInvite!(current.invite.inviteId), '邀请没有撤销成功，请重试。')
          setTyped('')
        }}>{t('确认')}</button>
    </div>}
  </>
}
