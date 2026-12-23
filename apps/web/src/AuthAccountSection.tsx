import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { authMailError, useAuthMailText } from './auth-mail-copy'
import { useUiText } from '../../desktop/src/renderer/src/interface-language'
import { FormMessage } from '../../desktop/src/renderer/src/loom-native/Controls'
import { SettingRow, SettingsLoading, SettingsSection } from '../../desktop/src/renderer/src/loom-native/SettingsPrimitives'
import { deviceDisplayLabel, formatDeviceTime, LoginDeviceList, revokeOtherDevices } from '../../desktop/src/renderer/src/loom-native/PairedDevicesSection'
// 新密码的长度/确认规则与重置页共用一条：服务端只认 12 字符起、256 字节内。
import { newPasswordProblem } from './ResetPasswordPage'
import { errorNotice, type ErrorNotice } from './error-notice'

/* 「我的账号」：身份、登录方式绑定、密码、本机登录设备，以及一句数据可被管理员审阅的实话。
 *
 * 边界：本文件是纯受控的展示层——所有服务调用都来自注入的 `AuthAccountPort`，本文件不发路由、
 * 不读凭据、不猜权限。读一次 = `load()`；任何写成功一律重读 Host 自己的答复，不在本地删行或
 * 乐观加行。密码只存在于本组件的输入状态里：不写 localStorage/sessionStorage、不进 URL、不回显、
 * 不拼进错误信息；界面永远不显示密码哈希、会话令牌或 OAuth token（端口类型里也没有这些字段）。
 *
 * 失败分两种：第一次读不到（没有可保留的值）与之后的刷新失败（保住上一批真值）。两者都只说
 * 失败本身并给重试，不拿默认值冒充 Host 的答复——与设置页其它分区同一条纪律。
 */

export type AccountRole = 'owner' | 'member'
export type AccountStatus = 'active' | 'disabled'
export type AccountCredentialKind = 'github' | 'google' | 'password'

/** 当前登录者。`userId` 由 Host 生成，界面只展示、不解析。 */
export type AccountUser = {
  userId: string
  /** 登录名：用户名或邮箱（Host 已按 trim + 小写存）。 */
  account: string
  displayName: string
  role: AccountRole
  status: AccountStatus
  createdAt?: number
}

/** 一种登录方式。`identifier` 是服务愿意公开的登录名，缺省就不显示；没有哈希、没有 token。
 *  `id` 是服务签发的凭据身份，解绑只认它（`DELETE /auth/me/credentials/{id}`）。 */
export type AccountCredential = {
  kind: AccountCredentialKind
  /** 缺省 = 这个服务没交回凭据 id；本页不按 kind 猜，解绑入口就不可用。 */
  id?: string
  bound: boolean
  identifier?: string
  boundAt?: number
}

/** 一台已登记的登录设备。`current` 只在 Host 说这台就是本页设备时为 true。 */
export type AccountDevice = {
  deviceId: string
  label: string
  pairedAt: number
  lastUsedAt: number
  revokedAt: number | null
  current?: boolean
}

export type AccountSnapshot = {
  user: AccountUser
  credentials: AccountCredential[]
  emailVerification?: { email: string | null; verified: boolean; available: boolean }
  /** 缺省 = 这个实例没有提供设备列表，本页不画设备块，不画成空表。 */
  devices?: AccountDevice[]
}

/** 全部由接线层实现（`/api/v1/auth/*`）。缺哪个方法，对应入口就明确不可用。 */
export type AuthAccountPort = {
  load(): Promise<AccountSnapshot>
  resendEmailVerification?(): Promise<'sent' | 'unavailable' | 'not_applicable' | 'throttled'>
  /** 绑定走整页跳转，由接线层发起并处理回调，本组件不等结果。 */
  beginBind(kind: 'github' | 'google'): void
  /** 只按服务签发的凭据 id 解绑；接口不认 provider 名。 */
  unbind(credentialId: string): Promise<void>
  /** 服务只收 `{identifier, password}`；旧密码不由这个接口校验（会话身份就是授权）。 */
  setPassword(input: { identifier: string; password: string }): Promise<void>
  /** 缺省 = 不提供设备撤销，本页只展示设备，并明说这里不能撤销。 */
  revokeDevice?(deviceId: string): Promise<void>
  /** 认证下载由接线层完成；无目标用户参数，组件只收到本文档的短期 blob 地址。 */
  prepareMyExport?(): Promise<{ url: string; filename: string; expiresAt: number }>
}

export type AuthAccountSectionProps = {
  port: AuthAccountPort
  view?: 'all' | 'security' | 'devices'
  theme?: 'day' | 'night'
  /** 覆盖默认的数据可被管理员审阅说明。 */
  notice?: string
}

type AccountRead = { ok: true; snapshot: AccountSnapshot } | { ok: false; message: ErrorNotice }
type AccountState = { snapshot: AccountSnapshot | null; readError: ErrorNotice | null; refreshError: ErrorNotice | null }
type Confirm = { kind: 'unbind'; provider: 'github' | 'google'; credentialId: string } | { kind: 'device'; deviceId: string } | { kind: 'export' } | null

const NOTHING_READ: AccountState = { snapshot: null, readError: null, refreshError: null }
const GITHUB_OR_GOOGLE: ReadonlyArray<'github' | 'google'> = ['github', 'google']
const DATA_NOTICE = '你使用的是私有云服务，管理员可以查看和导出你的空间数据'

function applyRead(current: AccountState, result: AccountRead): AccountState {
  if (result.ok) return { snapshot: result.snapshot, readError: null, refreshError: null }
  if (current.snapshot) return { snapshot: current.snapshot, readError: null, refreshError: result.message }
  return { snapshot: null, readError: result.message, refreshError: null }
}

export function AuthAccountSection({ port, notice, view = 'all', theme }: AuthAccountSectionProps) {
  const t = useUiText()
  const mailText = useAuthMailText()
  const [emailMessage, setEmailMessage] = useState('')
  const [state, setState] = useState<AccountState>(NOTHING_READ)
  const [confirm, setConfirm] = useState<Confirm>(null)
  const [writing, setWriting] = useState<string | null>(null)
  const [writeError, setWriteError] = useState<ErrorNotice | null>(null)
  const [download, setDownload] = useState<{ url: string; filename: string; expiresAt: number } | null>(null)
  const [editingPassword, setEditingPassword] = useState(false)
  const [identifier, setIdentifier] = useState('')
  const [nextPassword, setNextPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [passwordError, setPasswordError] = useState('')
  const [passwordSaved, setPasswordSaved] = useState(false)
  const alive = useRef(true)
  // 只有最新一次读取能落回 state；写入成功推进 epoch，把它们之前发出的响应整条作废。
  const ticket = useRef(0)
  // 写入互斥：一次只发一条服务写入，写的时候也不再发新的读取。
  const acting = useRef(false)

  const read = useCallback(async () => {
    if (acting.current) return
    const mine = ++ticket.current
    try {
      const snapshot = await port.load()
      if (!alive.current || mine !== ticket.current) return
      setState(current => applyRead(current, { ok: true, snapshot }))
    } catch (cause) {
      if (!alive.current || mine !== ticket.current) return
      setState(current => applyRead(current, { ok: false, message: errorNotice(cause, '无法加载账号信息') }))
    }
  }, [port])

  useEffect(() => {
    alive.current = true
    void read()
    return () => { alive.current = false }
  }, [read])

  const run = useCallback(async (label: string, action: () => Promise<void>, fallback: string): Promise<boolean> => {
    if (acting.current) return false
    acting.current = true
    setWriting(label); setWriteError(null)
    let failed = false
    try { await action() }
    catch (cause) {
      failed = true
      if (alive.current) setWriteError(errorNotice(cause, fallback))
    } finally {
      acting.current = false
      if (alive.current) setWriting(null)
    }
    if (failed || !alive.current) return false
    ticket.current++
    await read()
    return true
  }, [read])

  const prepareExport = async (): Promise<void> => {
    if (!port.prepareMyExport || acting.current) return
    acting.current = true
    setWriting('export'); setWriteError(null); setDownload(null)
    try {
      const result = await port.prepareMyExport()
      if (alive.current) setDownload(result)
    } catch (cause) {
      if (alive.current) setWriteError(errorNotice(cause, '导出失败，请重试'))
    } finally {
      acting.current = false
      if (alive.current) setWriting(null)
    }
  }

  const submitPassword = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (acting.current) return
    // 登录账号由人确认：只在已有密码凭据时预填它的 subject，其余一律留空手填。
    const account = identifier.trim()
    if (!account) { setPasswordError('请输入登录账号'); return }
    const problem = newPasswordProblem(nextPassword, confirmation)
    if (problem) { setPasswordError(problem); return }
    setPasswordError('')
    // 服务只收 {identifier, password}：旧密码不由这个接口校验，所以不先问输入。
    const done = await run('password', () => port.setPassword({ identifier: account, password: nextPassword }), '密码未保存，请重试')
    if (!done || !alive.current) return
    // 成功后立刻清掉三份输入；它们从来只在这一个状态里存在。
    setEditingPassword(false); setIdentifier(''); setNextPassword(''); setConfirmation(''); setPasswordSaved(true)
  }

  const snapshot = state.snapshot
  const credentials = snapshot?.credentials ?? []
  const devices = snapshot?.devices ?? null
  const hasPassword = credentials.some(item => item.kind === 'password' && item.bound)
  const credentialOf = (kind: AccountCredentialKind): AccountCredential | undefined =>
    credentials.find(item => item.kind === kind)

  const currentId = devices?.find(device => device.current && device.revokedAt === null)?.deviceId ?? null
  const revokeBatch = async (targets: AccountDevice[]) => {
    if (!port.revokeDevice) return
    let failed: string[] = []
    const done = await run('devices', async () => {
      failed = await revokeOtherDevices(targets, () => alive.current ? currentId : null, id => port.revokeDevice!(id))
    }, '撤销登录失败，请重试')
    return done ? failed : undefined
  }
  const readStatus = state.readError
    ? <SettingRow title={t('账号信息加载失败')}
      description={<>{t(state.readError.text)}{state.readError.diagnostic && <details><summary>{t('诊断详情')}</summary><pre>{state.readError.diagnostic}</pre></details>}</>}>
      <button type="button" className="ln-action" onClick={() => { void read() }}>{t('重试')}</button>
    </SettingRow>
    : <SettingsLoading label={t('正在加载账号信息…')} rows={3}/>

  return <>
    {view !== 'devices' && <SettingsSection id="settings-auth-account" title={t('我的账号')} description={t('在这里管理登录方式，头像和显示名可在「个人资料」中修改')}>
      {!snapshot ? readStatus : <>
            <SettingRow title={t('登录账号')} description={snapshot.user.account}>
              <span className="ln-settings-value">{snapshot.user.role === 'owner' ? t('管理员') : t('成员')} · {snapshot.user.status === 'active' ? t('正常') : t('已停用')}</span>
            </SettingRow>
            {snapshot.emailVerification && <SettingRow title={mailText('验证邮箱')}
              description={snapshot.emailVerification.email ?? mailText('没有可验证的邮箱')}>
              <span className="ln-settings-value">{mailText(snapshot.emailVerification.verified ? '已验证' : '未验证')}</span>
              {!snapshot.emailVerification.verified && snapshot.emailVerification.email && port.resendEmailVerification && <button type="button" className="ln-action"
                disabled={writing !== null || !snapshot.emailVerification.available} onClick={() => {
                  setEmailMessage('')
                  void run('email:verify', async () => {
                    let result: 'sent' | 'unavailable' | 'not_applicable' | 'throttled'
                    try { result = await port.resendEmailVerification!() }
                    catch (cause) {
                      // 人话用邮件文案，原始 code 交给诊断详情：两者都不丢。
                      const failure = new Error(mailText(authMailError(cause))) as Error & { code?: string }
                      if (cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string') failure.code = cause.code
                      throw failure
                    }
                    if (alive.current) setEmailMessage(result === 'sent' ? '验证邮件已发送，请留意收件箱和垃圾邮件'
                      : result === 'throttled' ? '发送过于频繁，请稍后再试'
                        : result === 'not_applicable' ? '没有可验证的邮箱' : '邮件服务暂不可用，请联系管理员')
                  }, mailText('发送失败，请稍后再试'))
                }}>{mailText(writing === 'email:verify' ? '正在发送…' : '重新发送验证邮件')}</button>}
              {!snapshot.emailVerification.available && <span>{mailText('邮件服务暂不可用，请联系管理员')}</span>}
              {emailMessage && <span role="status">{mailText(emailMessage)}</span>}
            </SettingRow>}
            {GITHUB_OR_GOOGLE.map(provider => {
              const credential = credentialOf(provider)
              const name = provider === 'github' ? 'GitHub' : 'Google'
              const isBound = credential?.bound === true
              const credentialId = credential?.id ?? ''
              return <SettingRow key={provider} title={t('绑定 {0}', name)}
                description={isBound
                  ? (credential?.identifier ? t('已绑定：{0}', credential.identifier) : t('已绑定'))
                    + (credentialId ? '' : ` · ${t('暂不支持解绑')}`)
                  : t('未绑定')}>
                <button type="button" className="ln-action" disabled={writing !== null || (isBound && !credentialId)}
                  onClick={() => {
                    if (!isBound) { port.beginBind(provider); return }
                    if (!credentialId) return
                    setWriteError(null); setConfirm({ kind: 'unbind', provider, credentialId })
                  }}>{isBound ? t('解绑') : t('绑定')}</button>
              </SettingRow>
            })}
            <SettingRow title={t('密码')}
              description={hasPassword ? t('已设置') : t('未设置')}>
              <button type="button" className="ln-action" disabled={writing !== null} aria-expanded={editingPassword}
                onClick={() => {
                  setPasswordError(''); setPasswordSaved(false)
                  if (!editingPassword) {
                    // 预填只认已有密码凭据的登录名，其次才用服务自己声明的非空账号；不从 OAuth 主体、用户 id 或邮箱验证里推。
                    setIdentifier(credentialOf('password')?.identifier ?? (snapshot.user.account || ''))
                  } else {
                    setIdentifier('')
                  }
                  setNextPassword(''); setConfirmation('')
                  setEditingPassword(value => !value)
                }}>
                {editingPassword ? t('收起') : hasPassword ? t('修改密码') : t('设置密码')}</button>
              {passwordSaved && <span role="status">{t('密码已保存')}</span>}
            </SettingRow>
            <SettingRow title={t('谁能查看我的数据')} description={notice ?? t(DATA_NOTICE)}/>
            {snapshot.user.role === 'member' && <SettingRow title={t('导出我的数据')}
              description={port.prepareMyExport
                ? t('和管理员导出的范围相同，包含 9 张数据表和文件清单。超过 4 MiB 的文件只列在清单里，不能用它做完整备份。')
                : t('暂不支持导出数据')}>
              <button type="button" className="ln-action" disabled={!port.prepareMyExport || writing !== null}
                onClick={() => { if (!port.prepareMyExport) return; setWriteError(null); setConfirm({ kind: 'export' }) }}>
                {writing === 'export' ? t('正在准备导出…') : t('导出我的数据')}</button>
            </SettingRow>}
            {download && <SettingRow title={download.filename}
              description={t('下载链接有效期至 {0}', formatDeviceTime(download.expiresAt))}>
              <a className="ln-action" href={download.url} download={download.filename}>{t('下载 {0}', download.filename)}</a>
            </SettingRow>}
          </>}
    </SettingsSection>}
    {view !== 'devices' && editingPassword && <SettingsSection id="settings-auth-password" title={t('设置新密码')} description={t('密码只发给当前连接的 LOOM，页面不会保存或显示密码')}>
      <form className="ln-settings-inset ln-password-form" onSubmit={event => { void submitPassword(event) }}>
        <label className="ln-field">
          <span>{t('登录账号')}</span>
          <input autoComplete="username" spellCheck={false} autoCapitalize="off" value={identifier} disabled={writing !== null}
            onChange={event => setIdentifier(event.target.value)}/>
          <small>{t('更改登录账号后，请用新账号登录。原邮箱的验证将失效。')}</small>
        </label>
        <label className="ln-field">
          <span>{t('新密码')}</span>
          <input type="password" autoComplete="new-password" value={nextPassword} disabled={writing !== null}
            onChange={event => setNextPassword(event.target.value)}/>
          <small>{t('至少 12 个字符，最多 256 个 UTF-8 字节')}</small>
        </label>
        <label className="ln-field">
          <span>{t('确认新密码')}</span>
          <input type="password" autoComplete="new-password" value={confirmation} disabled={writing !== null}
            onChange={event => setConfirmation(event.target.value)}/>
        </label>
        {passwordError && <FormMessage error>{t(passwordError)}</FormMessage>}
        <footer className="ln-form-actions">
          <button type="button" className="ln-action" disabled={writing !== null}
            onClick={() => { setEditingPassword(false); setIdentifier(''); setNextPassword(''); setConfirmation(''); setPasswordError('') }}>{t('取消')}</button>
          <button type="submit" className="ln-action is-primary" disabled={writing !== null}>
            {writing === 'password' ? t('保存中…') : t('保存密码')}</button>
        </footer>
      </form>
    </SettingsSection>}
    {view !== 'security' && (devices !== null || view === 'devices') && <SettingsSection id="settings-auth-devices" title={t('登录设备')}
      description={devices === null ? undefined : port.revokeDevice ? t('撤销登录后，设备需要重新登录才能访问你的空间') : t('这里只能查看设备，不能撤销登录')}>
      {!snapshot ? readStatus : !devices ? <SettingRow title={t('暂时无法查看登录设备')}/>
        : devices.length === 0 ? <SettingRow title={t('暂无登录记录')}/>
        : <LoginDeviceList rows={devices} currentId={currentId} busy={writing !== null || confirm !== null} theme={theme}
          onBatch={port.revokeDevice ? revokeBatch : undefined} renderRow={(device, current, checkbox) =>
            <SettingRow key={device.deviceId} title={deviceDisplayLabel(device, devices)}
              description={<>{current ? t('本机') : device.revokedAt !== null ? t('已撤销') : t('已登记')} · {t('最近使用')} {formatDeviceTime(device.lastUsedAt)}</>}>
              {checkbox}
              <button type="button" className="ln-action" disabled={!port.revokeDevice || writing !== null || device.revokedAt !== null}
                aria-label={device.revokedAt !== null ? t('已撤销') : t('撤销 {0} 的登录', deviceDisplayLabel(device, devices))}
                onClick={() => { if (!port.revokeDevice) return; setWriteError(null); setConfirm({ kind: 'device', deviceId: device.deviceId }) }}>
                {device.revokedAt !== null ? t('已撤销') : t('撤销登录')}</button>
            </SettingRow>}/>}
    </SettingsSection>}
    {state.refreshError && <>
      <FormMessage error>{t(state.refreshError.text)} {t('仍显示上次的账号信息')}</FormMessage>
      <button type="button" className="ln-action" disabled={writing !== null} onClick={() => { void read() }}>{t('重新读取')}</button>
      {state.refreshError.diagnostic && <details><summary>{t('诊断详情')}</summary><pre>{state.refreshError.diagnostic}</pre></details>}
    </>}
    {writeError && <>
      <FormMessage error>{t(writeError.text)}</FormMessage>
      {writeError.diagnostic && <details><summary>{t('诊断详情')}</summary><pre>{writeError.diagnostic}</pre></details>}
    </>}
    {confirm && <div className="ln-unsaved-notice" role="alertdialog" aria-label={t('确认操作')}>
      <span>{confirm.kind === 'unbind'
        ? t('解绑后，这种登录方式将无法使用，也不会自动关联到其他账号')
        : confirm.kind === 'export'
          ? t('导出内容包括你的 9 张数据表和文件清单，不含密码或登录凭据。开始导出？')
          : t('撤销后，这台设备需要重新登录')}</span>
      <button type="button" className="ln-action" disabled={writing !== null} onClick={() => setConfirm(null)}>{t('取消')}</button>
      <button type="button" className={confirm.kind === 'export' ? 'ln-action is-primary' : 'ln-action is-danger'} disabled={writing !== null} onClick={() => {
        const current = confirm
        if (!current) return
        setConfirm(null)
        if (current.kind === 'unbind') void run('unbind', () => port.unbind(current.credentialId), '解绑失败，请重试')
        else if (current.kind === 'export') void prepareExport()
        else if (port.revokeDevice) { const revoke = port.revokeDevice; void run('device', () => revoke(current.deviceId), '撤销登录失败，请重试') }
      }}>{t('确认')}</button>
    </div>}
  </>
}
