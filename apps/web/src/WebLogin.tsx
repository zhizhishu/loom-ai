import { useAuthMailText } from './auth-mail-copy'
import { LoomMark } from '../../desktop/src/renderer/src/loom-native/Avatar'
import type { InterfaceLanguageApi } from '@contracts'
import { LanguagePreferenceOptions } from '../../desktop/src/renderer/src/LanguagePreferenceControl'
import { changeInterfaceLanguage, useUiText } from '../../desktop/src/renderer/src/interface-language'
import { useEffect, useRef, useState, type FormEvent } from 'react'

type LoginStatus = 'restoring' | 'scanning' | 'submitting' | null

/** 第三方登录：只有 GitHub 与 Google 两种，和 Host 的 `credential.kind` 同名。 */
export type AuthProviderKind = 'github' | 'google'
/** 用户点第三方登录时在做什么：普通登录，还是首次认领管理员并绑定。 */
export type OAuthIntent = 'login' | 'claim-owner'

/**
 * `GET /api/v1/auth/status` 里本页要用的可用能力。
 *
 * 三种取值刻意分开：`undefined` = 接线层没提供（老接线，只画 Token 入口，行为与改动前逐字一致）；
 * `null` = 已接线但还没读到（画“正在读取登录方式”，不拿 Token 入口冒充新部署的主入口）；
 * 对象 = Host 的答复。没配置的 provider 一律按不可用画，不假装能点。
 */
export type AuthStatus = {
  providers?: Partial<Record<AuthProviderKind, boolean>>
  mailEnabled?: boolean
  /** 首次认领窗口已关闭（实例已经有管理员）。 */
  bootstrapLocked: boolean
  hasBootstrapCode?: boolean
  /** 实例要求管理员必须绑定 GitHub。 */
  ownerGithubRequired: boolean
  /** 实例的管理员是否已经完成 GitHub 绑定。 */
  ownerGithubBound: boolean
  /** 闭关总闸：false 时普通成员不能登录。 */
  allowMemberLogin: boolean
}

/** 账号密码登录：只装用户键入的原文，本组件不落盘、不进地址栏、不写日志。 */
export type PasswordLoginInput = { account: string; password: string }
/** 邀请码注册：邀请 token 由接线层从地址片段交给本组件，这里只原样回传。 */
export type InviteRedeemInput = { inviteToken: string; account: string; password: string }

export type WebLoginProps = {
  languageApi: InterfaceLanguageApi
  hostKind: 'desktop' | 'server' | null
  status: LoginStatus
  error: string | null
  /** 可选：仅在错误提示的「诊断详情」里展示的原始码/HTTP 状态。 */
  errorDiagnostic?: string | null
  onLogin(token: string): void
  /** 可选：Host 的登录能力；缺省时本页与旧接线完全一致。 */
  authStatus?: AuthStatus | null
  /** 可选：接线层取到的邀请 token；本组件不读地址栏、不写存储、不回显。 */
  inviteToken?: string | null
  onForgotPassword?(): void
  onPasswordLogin?(input: PasswordLoginInput): Promise<void>
  /** 整页跳转由接线层发起：本组件只报告 provider 与意图，不等回调结果。 */
  onOAuthLogin?(provider: AuthProviderKind, intent: OAuthIntent, bootstrapCode?: string): void
  onRedeemInvite?(input: InviteRedeemInput): Promise<void>
}

/** 账号口径与 Host 一致：trim + 小写，用户名或邮箱都行，长度 3..128。 */
export function normalizeAccount(value: string): string { return value.trim().toLowerCase() }

/** 只挡 Host 一定会拒的输入；密码策略、账号是否被占、邀请是否过期都交给 Host 裁决。 */
export function accountProblem(value: string): string {
  const length = normalizeAccount(value).length
  return length < 3 || length > 128 ? '账号请填 3 到 128 个字符。' : ''
}

type LoginNotice = { text: string; diagnostic?: string }

function noticeOf(cause: unknown, fallback: string): LoginNotice {
  const text = cause instanceof Error && cause.message ? cause.message : fallback
  const record = cause && typeof cause === 'object' ? cause as { code?: unknown; status?: unknown } : null
  const code = typeof record?.code === 'string' && record.code ? record.code : ''
  const status = typeof record?.status === 'number' && record.status > 0 ? `HTTP ${record.status}` : ''
  const diagnostic = [code, status].filter(Boolean).join(' · ')
  return diagnostic ? { text, diagnostic } : { text }
}

/** 眼睛按钮：与既有 Token 字段同一套类名与图标，只是标签跟着字段走。 */
function RevealButton({ revealed, disabled, showLabel, hideLabel, onToggle }: {
  revealed: boolean
  disabled: boolean
  showLabel: string
  hideLabel: string
  onToggle(): void
}) {
  return <button className="web-login-reveal" type="button" disabled={disabled}
    aria-label={revealed ? hideLabel : showLabel} title={revealed ? hideLabel : showLabel}
    aria-pressed={revealed} onClick={onToggle}>
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" />
      {revealed && <path d="m3 3 18 18" />}
    </svg>
  </button>
}

/**
 * Authentication presentation only; session and editor ownership stay in WebEntry/ConsoleClient.
 *
 * 两套入口共存：Host 提供了 `authStatus` 时，主入口是第三方登录 + 账号密码 + 邀请注册，
 * 传统登录 Token 收进可折叠区（个人 Desktop 兼容，不是 Server 主入口）；没有 `authStatus`
 * 时保持旧布局。密码与 Token 只存在于组件状态里，不进 URL、不进本地存储、不回显。
 */
export function WebLogin({ hostKind, status, error, errorDiagnostic, onLogin, languageApi, authStatus, inviteToken, onPasswordLogin, onOAuthLogin, onRedeemInvite, onForgotPassword }: WebLoginProps) {
  const t = useUiText()
  const mailText = useAuthMailText()
  const [languageError, setLanguageError] = useState(false)
  const languageRequest = useRef(0)
  // 传统登录 Token：保持既有行为（提交后立刻清空、状态一变就收起明文）。
  const [credential, setCredential] = useState('')
  const [revealed, setRevealed] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  // 账号密码 / 邀请注册：失败时保留用户已键入的内容，只清空从不保存到别处。
  const [mode, setMode] = useState<'signin' | 'register'>(inviteToken?.trim() ? 'register' : 'signin')
  const [account, setAccount] = useState('')
  const [claimCode, setClaimCode] = useState('')
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [passwordShown, setPasswordShown] = useState(false)
  const [pending, setPending] = useState<'password' | 'invite' | null>(null)
  const [localError, setLocalError] = useState<LoginNotice | null>(null)
  const firstField = useRef<HTMLInputElement>(null)

  const wired = authStatus !== undefined
  const reading = authStatus === null
  const configured = authStatus ?? null
  const pendingRestore = status === 'restoring' || status === 'scanning'
  const busy = status !== null || pending !== null
  const notice: LoginNotice | null = localError ?? (error ? { text: error, ...(errorDiagnostic ? { diagnostic: errorDiagnostic } : {}) } : null)
  const message = notice?.text ?? null
  const githubReady = configured?.providers?.github === true
  const googleReady = configured?.providers?.google === true
  // 首次认领向导：还没关闭认领窗口、实例要求绑定 GitHub、且管理员还没绑定时才画。
  const claimOwner = configured !== null && configured.ownerGithubRequired && !configured.ownerGithubBound
  const unconfigured: string[] = []
  if (configured !== null && !githubReady) unconfigured.push('GitHub')
  if (configured !== null && !googleReady) unconfigured.push('Google')

  useEffect(() => {
    if (inviteToken?.trim()) { setMode('register'); setLocalError(null) }
  }, [inviteToken])

  useEffect(() => {
    if (status === null) {
      if (wired) firstField.current?.focus()
      else input.current?.focus()
    } else { setRevealed(false); setCredential('') }
  }, [status, wired])

  const submitToken = (event: FormEvent): void => {
    event.preventDefault()
    if (status !== null || !credential.trim()) return
    const token = credential.trim()
    setLocalError(null); setCredential(''); setRevealed(false)
    onLogin(token)
  }

  const submitAccount = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy) return
    const normalized = normalizeAccount(account)
    const problem = accountProblem(normalized)
    if (problem) { setLocalError({ text: problem }); return }
    if (!password) { setLocalError({ text: '请填写密码。' }); return }
    if (mode === 'register') {
      const token = inviteToken?.trim() ?? ''
      if (confirmation !== password) { setLocalError({ text: '两次输入的密码不一致。' }); return }
      if (!token) { setLocalError({ text: '没有可用的邀请链接，请让管理员重新生成。' }); return }
      if (!onRedeemInvite) { setLocalError({ text: '这个实例没有开放邀请注册。' }); return }
      setLocalError(null); setPending('invite')
      try { await onRedeemInvite({ inviteToken: token, account: normalized, password }) }
      catch (cause) { setLocalError(noticeOf(cause, '注册未完成，请重试。')) }
      finally { setPending(null) }
      return
    }
    if (!onPasswordLogin) { setLocalError({ text: '这个实例没有开放账号密码登录。' }); return }
    setLocalError(null); setPending('password')
    try { await onPasswordLogin({ account: normalized, password }) }
    catch (cause) { setLocalError(noticeOf(cause, '登录未完成，请重试。')) }
    finally { setPending(null) }
  }

  const submitLabel = pending === 'invite' ? t('正在注册…')
    : pending === 'password' || status === 'submitting' ? t('正在登录…')
      : mode === 'register' ? t('注册并登录') : t('登录')

  return <main className="web-login-overlay">
    <div className="web-login-language">
      <LanguagePreferenceOptions name="web-login-language" className="onboarding-language" onChange={preference => {
        const request = ++languageRequest.current
        setLanguageError(false)
        void changeInterfaceLanguage(languageApi, preference).catch(() => { if (request === languageRequest.current) setLanguageError(true) })
      }} />
      {languageError && <p className="web-login-error" role="alert">{t('语言偏好未能保存，请重试。')}</p>}
    </div>
    <div className="web-login-stage">
      <section className="web-login" aria-labelledby="web-login-title">
        <header className="web-login-identity">
          <div className="web-login-mark"><LoomMark/></div>
          <h1 id="web-login-title">LOOM</h1>
          <p className="web-login-description">{t('继续你的协作。')}</p>
        </header>
        {pendingRestore ? <div className="web-login-pending" role="status">
          <span className="web-login-spinner" aria-hidden="true" />
          <span>{status === 'scanning' ? t('正在扫码登录…') : t('正在恢复登录…')}</span>
        </div> : reading ? <div className="web-login-pending" role="status">
          <span className="web-login-spinner" aria-hidden="true" />
          <span>{t('正在读取登录方式…')}</span>
        </div> : !wired ? <form onSubmit={submitToken}>
          <label className="web-login-label" htmlFor="administrator-token">{t('登录 Token')}</label>
          <div className="web-login-field">
            <input ref={input} id="administrator-token" name="password" type={revealed ? 'text' : 'password'}
              placeholder={t('输入 64 位的 Token')} value={credential} autoComplete="current-password"
              spellCheck={false} autoCapitalize="off" aria-invalid={!!error}
              aria-describedby={error ? 'web-login-error web-login-help' : 'web-login-help'}
              onChange={event => setCredential(event.target.value)} required disabled={status !== null} />
            <RevealButton revealed={revealed} disabled={status !== null}
              showLabel={t('显示登录 Token')} hideLabel={t('隐藏登录 Token')} onToggle={() => setRevealed(value => !value)} />
          </div>
          {error && <p id="web-login-error" className="web-login-error" role="alert">{t(error)}</p>}
          <button className="web-login-submit" type="submit" disabled={status !== null || !credential.trim()}>
            {status === 'submitting' ? t('正在登录…') : t('登录')}
          </button>
          <p id="web-login-help" className="web-login-help">{hostKind === 'desktop'
            ? t('在 Desktop「设置 → 能力 → 远程连接」中查看。')
            : hostKind === 'server' ? t('在 Server 启动终端中查看。') : t('请输入此服务的登录 Token。')}</p>
        </form> : <>
          {claimOwner && <>
            <p className="web-login-label">{t('首次认领：把 GitHub 绑定为实例管理员')}</p>
            <p className="web-login-help" id="web-login-claim-help">{t('这个实例还没有管理员。用 GitHub 登录会把当前 GitHub 账号绑定为管理员；绑定之后只有管理员能打开管理台，普通成员不能。')}</p>
            {configured?.hasBootstrapCode && <label className="web-login-label">{t('首次绑定码（来自服务器终端）')}<input type="password" autoComplete="off" value={claimCode} onChange={e => setClaimCode(e.target.value)}/></label>}
            <button type="button" className="web-login-submit" disabled={busy || !githubReady || !onOAuthLogin || (!!configured?.hasBootstrapCode && !claimCode.trim())}
              aria-describedby={githubReady ? 'web-login-claim-help' : 'web-login-claim-help web-login-claim-blocked'}
              onClick={() => {onOAuthLogin?.('github', 'claim-owner', claimCode.trim() || undefined); setClaimCode('')}}>{t('使用 GitHub 认领并绑定管理员')}</button>
            {!githubReady && <p className="web-login-help" id="web-login-claim-blocked">{t('管理员还没有配置 GitHub 登录，首次认领暂时无法完成，请联系部署者。')}</p>}
          </>}
          {!claimOwner && <>
            <button type="button" className="web-login-submit" disabled={busy || !githubReady || !onOAuthLogin}
              onClick={() => onOAuthLogin?.('github', 'login')}>{t('使用 GitHub 登录')}</button>
            <button type="button" className="web-login-submit" disabled={busy || !googleReady || !onOAuthLogin}
              onClick={() => onOAuthLogin?.('google', 'login')}>{t('使用 Google 登录')}</button>
          </>}
          {!onOAuthLogin
            ? <p className="web-login-help">{t('这个实例没有提供第三方登录入口。')}</p>
            : unconfigured.length > 0 && <p className="web-login-help">{t('{0} 登录还没有配置，对应按钮暂不可用。', unconfigured.join(' / '))}</p>}
          {!claimOwner && <form onSubmit={event => { void submitAccount(event) }}>
            <label className="web-login-label" htmlFor="web-login-account">{t('账号或邮箱')}</label>
            <div className="web-login-field">
              <input ref={firstField} id="web-login-account" name="username" type="text" value={account}
                placeholder={t('用户名或邮箱')} autoComplete="username" spellCheck={false} autoCapitalize="off"
                aria-invalid={!!message} aria-describedby={message ? 'web-login-error web-login-account-help' : 'web-login-account-help'}
                onChange={event => setAccount(event.target.value)} disabled={busy} />
            </div>
            <label className="web-login-label" htmlFor="web-login-password">{t('密码')}</label>
            <div className="web-login-field">
              <input id="web-login-password" name="password" type={passwordShown ? 'text' : 'password'} value={password}
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'} spellCheck={false}
                aria-invalid={!!message} aria-describedby={message ? 'web-login-error web-login-account-help' : 'web-login-account-help'}
                onChange={event => setPassword(event.target.value)} disabled={busy} />
              <RevealButton revealed={passwordShown} disabled={busy}
                showLabel={t('显示密码')} hideLabel={t('隐藏密码')} onToggle={() => setPasswordShown(value => !value)} />
            </div>
            {mode === 'register' && <>
              <label className="web-login-label" htmlFor="web-login-password-confirm">{t('再输一次密码')}</label>
              <div className="web-login-field">
                <input id="web-login-password-confirm" name="password-confirm" type={passwordShown ? 'text' : 'password'}
                  value={confirmation} autoComplete="new-password" spellCheck={false}
                  aria-describedby={message ? 'web-login-error web-login-account-help' : 'web-login-account-help'}
                  onChange={event => setConfirmation(event.target.value)} disabled={busy} />
              </div>
            </>}
            <button className="web-login-submit" type="submit"
              disabled={busy || (mode === 'register' ? !onRedeemInvite : !onPasswordLogin)}>{submitLabel}</button>
            {mode === 'signin' && <p className="web-login-help">{configured?.mailEnabled === true && onForgotPassword
              ? <button type="button" disabled={busy} onClick={onForgotPassword}>{mailText('忘记密码？')}</button>
              : mailText('请联系管理员重置密码')}</p>}
            <p id="web-login-account-help" className="web-login-help">{mode === 'register'
              ? t('用这个邀请链接创建一个新账号；注册完成后就用这个账号登录。')
              : t('没有公开注册；新成员只能通过管理员发出的邀请链接加入。')}</p>
            {mode === 'register' && <p className="web-login-help">
              <button type="button" disabled={busy} onClick={() => { setMode('signin'); setLocalError(null) }}>{t('已有账号？改用密码登录')}</button>
            </p>}
            {configured !== null && !configured.allowMemberLogin && <p className="web-login-help">{t('这个实例当前只允许管理员登录，成员登录已关闭。')}</p>}
            <p className="web-login-help">{t('此实例为私有云端部署，实例管理员可审阅并导出你的空间数据。')}</p>
          </form>}
          {notice && <div id="web-login-error" className="web-login-error" role="alert">
            <p>{t(notice.text)}</p>
            {notice.diagnostic && <details><summary>{t('诊断详情')}</summary><pre>{notice.diagnostic}</pre></details>}
          </div>}
          {((hostKind === 'desktop' && !claimOwner) || hostKind === 'server') && <details className="web-login-help">
            <summary>{hostKind === 'desktop' ? t('使用登录 Token（个人 Desktop 兼容）') : t('使用旧版管理员令牌')}</summary>
            <form onSubmit={submitToken}>
              <label className="web-login-label" htmlFor="administrator-token">{t('登录 Token')}</label>
              <div className="web-login-field">
                <input ref={input} id="administrator-token" name="password" type={revealed ? 'text' : 'password'}
                  placeholder={t('输入 64 位的 Token')} value={credential} autoComplete="current-password"
                  spellCheck={false} autoCapitalize="off" aria-invalid={!!error}
                  aria-describedby={error ? 'web-login-error web-login-help' : 'web-login-help'}
                  onChange={event => setCredential(event.target.value)} required disabled={status !== null} />
                <RevealButton revealed={revealed} disabled={status !== null}
                  showLabel={t('显示登录 Token')} hideLabel={t('隐藏登录 Token')} onToggle={() => setRevealed(value => !value)} />
              </div>
              <button className="web-login-submit" type="submit" disabled={status !== null || !credential.trim()}>
                {status === 'submitting' ? t('正在登录…') : t('登录')}
              </button>
              <p id="web-login-help" className="web-login-help">{hostKind === 'desktop'
                ? t('在 Desktop「设置 → 能力 → 远程连接」中查看。')
                : hostKind === 'server' ? t('在 Server 启动终端中查看。') : t('请输入此服务的登录 Token。')}</p>
            </form>
          </details>}
        </>}
      </section>
    </div>
  </main>
}
