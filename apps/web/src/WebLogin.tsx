import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { InterfaceLanguageApi } from '@contracts'
import { LoomMark } from '../../desktop/src/renderer/src/loom-native/Avatar'
import { LanguagePreferenceOptions } from '../../desktop/src/renderer/src/LanguagePreferenceControl'
import { changeInterfaceLanguage, useUiText } from '../../desktop/src/renderer/src/interface-language'
import { useAuthMailText } from './auth-mail-copy'
import type { WebAuthStatus } from './client'

type LoginStatus = 'restoring' | 'scanning' | 'submitting' | null
export type AuthProviderKind = 'github' | 'google'
export type OAuthIntent = 'login' | 'claim-owner'
type RequiredPolicy = 'bootstrapLocked' | 'ownerGithubRequired' | 'ownerGithubBound' | 'allowMemberLogin'
export type AuthStatus = Pick<WebAuthStatus, RequiredPolicy> &
  Partial<Omit<WebAuthStatus, RequiredPolicy | 'providers' | 'memberLogin'>> & {
    providers?: Partial<Record<AuthProviderKind, boolean>>
    memberLogin?: Partial<WebAuthStatus['memberLogin']>
  }
export type PasswordLoginInput = { account: string; password: string }
export type InviteRedeemInput = PasswordLoginInput & { inviteToken: string }
export type WebLoginProps = {
  languageApi: InterfaceLanguageApi
  hostKind: 'desktop' | 'server' | null
  status: LoginStatus
  error: string | null
  errorDiagnostic?: string | null
  onLogin(token: string): void
  authStatus?: AuthStatus | null
  inviteToken?: string | null
  onForgotPassword?(): void
  onPasswordLogin?(input: PasswordLoginInput): Promise<void>
  onOAuthLogin?(provider: AuthProviderKind, intent: OAuthIntent, bootstrapCode?: string): void
  onRedeemInvite?(input: InviteRedeemInput): Promise<void>
}

/** null is still loading; undefined means the legacy status endpoint was unavailable. */
export function resolveLoginView(
  { status, authStatus: auth, hostKind, inviteToken, onRedeemInvite, onPasswordLogin, onOAuthLogin }:
    Pick<WebLoginProps, 'status' | 'authStatus' | 'hostKind' | 'inviteToken' | 'onRedeemInvite' | 'onPasswordLogin' | 'onOAuthLogin'>,
  preferToken = false, preferSignIn = false
) {
  const pending = status === 'restoring' || status === 'scanning' || auth === null
  const personal = auth === undefined || (auth?.deployment ? auth.deployment === 'personal' : hostKind !== 'server')
  const claimRequired = auth?.ownerClaimRequired ?? (!!auth?.ownerGithubRequired && !auth.ownerGithubBound)
  const password = !!onPasswordLogin && !auth?.lockdownActive && (auth?.memberLogin?.password ?? auth?.allowMemberLogin ?? false)
  // Redeeming spends the invite before the subsequent login ticket is checked. An explicit
  // lockdown rejects that ticket; preserve the invite instead of starting either redemption path.
  const inviteBlocked = !!inviteToken?.trim() && auth?.lockdownActive === true && !claimRequired
  const invited = !!inviteToken?.trim() && !!onRedeemInvite && !inviteBlocked
  const register = invited && !(preferSignIn && password)
  const github = !inviteBlocked && !!onOAuthLogin && auth?.providers?.github === true && (auth.ownerLogin?.github !== false || auth.memberLogin?.github === true)
  const google = !inviteBlocked && !!onOAuthLogin && auth?.providers?.google === true && (auth.memberLogin?.google ?? auth.allowMemberLogin)
  const account = invited || password || github || google
  const kind = pending ? 'pending' : claimRequired ? 'claim' : personal && (preferToken || !account) ? 'token' : account ? 'account' : 'locked'
  return { kind, password, register, invited, github, google, inviteBlocked, canSwitch: personal && account && !pending && !claimRequired } as const
}

export function normalizeAccount(value: string): string { return value.trim().toLowerCase() }
export function accountProblem(value: string): string {
  const length = normalizeAccount(value).length
  return length < 3 || length > 128 ? '账号长度应为 3 到 128 个字符' : ''
}

type LoginNotice = { text: string; diagnostic?: string }
function noticeOf(cause: unknown, fallback: string): LoginNotice {
  const text = cause instanceof Error && cause.message ? cause.message : fallback
  const record = cause && typeof cause === 'object' ? cause as { code?: unknown; status?: unknown } : null
  const code = typeof record?.code === 'string' ? record.code : ''
  const status = typeof record?.status === 'number' && record.status > 0 ? `HTTP ${record.status}` : ''
  return { text, diagnostic: [code, status].filter(Boolean).join(' · ') }
}

function ProviderIcon({ provider }: { provider: AuthProviderKind }) {
  return provider === 'github' ? <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
    <path d="M12 .7a11.5 11.5 0 0 0-3.64 22.4c.58.11.79-.25.79-.55v-2.16c-3.21.7-3.88-1.36-3.88-1.36-.53-1.34-1.29-1.69-1.29-1.69-1.05-.72.08-.71.08-.71 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.56-.29-5.25-1.28-5.25-5.7 0-1.26.45-2.29 1.19-3.1-.12-.29-.51-1.47.11-3.06 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.62 1.59.23 2.77.11 3.06.74.81 1.19 1.84 1.19 3.1 0 4.43-2.7 5.4-5.27 5.69.42.36.78 1.06.78 2.14v3.19c0 .3.21.66.8.55A11.5 11.5 0 0 0 12 .7Z" />
  </svg> : <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
    <path fill="#4285f4" d="M23.5 12.3c0-.8-.07-1.6-.21-2.3H12v4.6h6.47a5.53 5.53 0 0 1-2.4 3.6v3h3.89c2.27-2.1 3.54-5.2 3.54-8.9Z" />
    <path fill="#34a853" d="M12 24c3.24 0 5.96-1.07 7.96-2.8l-3.89-3a7.24 7.24 0 0 1-10.86-3.9H1.2v3.1A12 12 0 0 0 12 24Z" />
    <path fill="#fbbc05" d="M5.21 14.3a7.35 7.35 0 0 1 0-4.6V6.6H1.2a12 12 0 0 0 0 10.8Z" />
    <path fill="#ea4335" d="M12 4.7c1.76 0 3.33.61 4.57 1.8L20 3.08A11.52 11.52 0 0 0 12 0 12 12 0 0 0 1.2 6.6l4.01 3.1a7.2 7.2 0 0 1 6.79-5Z" />
  </svg>
}

function RevealButton({ revealed, disabled, label, onToggle }: { revealed: boolean; disabled: boolean; label: string; onToggle(): void }) {
  return <button className="web-login-reveal" type="button" disabled={disabled} aria-label={label} title={label} aria-pressed={revealed} onClick={onToggle}>
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" />
      {revealed && <path d="m3 3 18 18" />}
    </svg>
  </button>
}

export function WebLogin(props: WebLoginProps) {
  const { status, error, errorDiagnostic, onLogin, languageApi, authStatus, inviteToken, onPasswordLogin, onOAuthLogin, onRedeemInvite, onForgotPassword } = props
  const t = useUiText()
  const mailText = useAuthMailText()
  const [languageError, setLanguageError] = useState(false)
  const languageRequest = useRef(0)
  const [preferToken, setPreferToken] = useState(false)
  const [preferSignIn, setPreferSignIn] = useState(false)
  const [credential, setCredential] = useState('')
  const [revealed, setRevealed] = useState(false)
  const [account, setAccount] = useState('')
  const [claimCode, setClaimCode] = useState('')
  const [password, setPassword] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [passwordShown, setPasswordShown] = useState(false)
  const [pending, setPending] = useState<'password' | 'invite' | null>(null)
  const [localError, setLocalError] = useState<LoginNotice | null>(null)
  const firstField = useRef<HTMLInputElement>(null)
  const view = resolveLoginView(props, preferToken, preferSignIn)
  const busy = status !== null || pending !== null
  const notice = localError ?? (error ? { text: error, diagnostic: errorDiagnostic } : null)
  const describedBy = notice ? 'web-login-error' : undefined

  useEffect(() => {
    setPreferSignIn(false); setPreferToken(false); setLocalError(null)
  }, [inviteToken])
  useEffect(() => {
    if (status === null) firstField.current?.focus()
    else { setRevealed(false); setCredential(''); setPasswordShown(false) }
  }, [status, view.kind, view.register])

  function switchForm() {
    setLocalError(null); setCredential(''); setRevealed(false); setPasswordShown(false); setPassword(''); setConfirmation('')
  }
  function submitToken(event: FormEvent) {
    event.preventDefault()
    if (busy || !credential.trim()) return
    const token = credential.trim()
    setLocalError(null); setCredential(''); setRevealed(false)
    onLogin(token)
  }
  async function submitAccount(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    const normalized = normalizeAccount(account)
    const problem = accountProblem(normalized)
    if (problem) { setLocalError({ text: problem }); return }
    if (!password) { setLocalError({ text: '请输入密码' }); return }
    if (view.register) {
      const token = inviteToken?.trim()
      if (confirmation !== password) { setLocalError({ text: '两次输入的密码不一致' }); return }
      if (!token || !onRedeemInvite) { setLocalError({ text: '邀请链接不可用，请联系管理员重新发送' }); return }
      setLocalError(null); setPending('invite')
      try { await onRedeemInvite({ inviteToken: token, account: normalized, password }) }
      catch (cause) { setLocalError(noticeOf(cause, '注册失败，请重试')) }
      finally { setPending(null) }
    } else if (onPasswordLogin && view.password) {
      setLocalError(null); setPending('password')
      try { await onPasswordLogin({ account: normalized, password }) }
      catch (cause) { setLocalError(noticeOf(cause, '登录失败，请重试')) }
      finally { setPending(null) }
    }
  }

  return <main className="web-login-overlay">
    {view.kind !== 'pending' && <div className="web-login-language">
      <LanguagePreferenceOptions name="web-login-language" className="onboarding-language" onChange={preference => {
        const request = ++languageRequest.current
        setLanguageError(false)
        void changeInterfaceLanguage(languageApi, preference).catch(() => { if (request === languageRequest.current) setLanguageError(true) })
      }} />
      {languageError && <p className="web-login-error" role="alert">{t('语言设置保存失败，请重试')}</p>}
    </div>}
    <div className="web-login-stage">
      <section className="web-login" data-view={view.kind} aria-labelledby="web-login-title">
        <header className="web-login-identity">
          <div className="web-login-mark"><LoomMark/></div><h1 id="web-login-title">LOOM</h1>
          {view.kind === 'account' && <p className="web-login-description">{view.register ? t('加入工作空间') : t('登录工作空间')}</p>}
          {view.kind === 'claim' && <p className="web-login-description">{t('设置首位管理员')}</p>}
        </header>
        {view.kind === 'pending' && <div className="web-login-pending" role="status">
          <span className="web-login-spinner" aria-hidden="true" />
          {status === 'scanning' ? t('正在扫码登录…') : status === 'restoring' ? t('正在恢复登录…') : t('正在加载登录方式…')}
        </div>}
        {view.kind === 'token' && <form onSubmit={submitToken}>
          <div className="web-login-field web-login-token">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="10" width="16" height="12" rx="3"/><path d="M7 10V7a5 5 0 0 1 10 0v3m-5 5v2"/></svg>
            <input ref={firstField} id="administrator-token" name="password" type={revealed ? 'text' : 'password'}
              aria-label={t('登录 Token')} placeholder={t('登录 Token')} value={credential} autoComplete="current-password"
              spellCheck={false} autoCapitalize="off" aria-invalid={!!notice} aria-describedby={describedBy}
              onChange={event => setCredential(event.target.value)} required disabled={busy} />
            <RevealButton revealed={revealed} disabled={busy} label={revealed ? t('隐藏登录 Token') : t('显示登录 Token')} onToggle={() => setRevealed(value => !value)} />
          </div>
          <button className="web-login-submit" type="submit" disabled={busy || !credential.trim()}>{busy ? t('正在登录…') : t('登录')}</button>
        </form>}
        {view.kind === 'claim' && (view.github ? <form onSubmit={event => {
          event.preventDefault()
          if (busy || (authStatus?.hasBootstrapCode && !claimCode.trim())) return
          onOAuthLogin?.('github', 'claim-owner', claimCode.trim() || undefined); setClaimCode('')
        }}>
          <p className="web-login-help">{t('用 GitHub 登录后，该账号将成为管理员。只有管理员能打开管理台。')}</p>
          {authStatus?.hasBootstrapCode && <label className="web-login-label">{t('首次绑定码（见服务器终端）')}
            <input ref={firstField} className="web-login-code" type="password" autoComplete="off" value={claimCode} disabled={busy} onChange={e => setClaimCode(e.target.value)}/>
          </label>}
          <button type="submit" className="web-login-submit" disabled={busy || (!!authStatus?.hasBootstrapCode && !claimCode.trim())}>
            <ProviderIcon provider="github"/>{t('使用 GitHub 认领并绑定管理员')}
          </button>
        </form> : <p className="web-login-help" role="status">{t('GitHub 登录尚未启用，请联系服务器维护人员')}</p>)}
        {(view.kind === 'locked' || (view.kind === 'token' && view.inviteBlocked) || (view.kind === 'account' && authStatus?.lockdownActive)) && <p className="web-login-help" role="status">{t('目前仅管理员可以登录')}</p>}
        {view.kind === 'account' && <>
          {view.github && <button type="button" className="web-login-submit web-login-provider" disabled={busy} onClick={() => onOAuthLogin?.('github', 'login')}>
            <ProviderIcon provider="github"/>{t('使用 GitHub 登录')}</button>}
          {view.google && <button type="button" className="web-login-submit web-login-provider" disabled={busy} onClick={() => onOAuthLogin?.('google', 'login')}>
            <ProviderIcon provider="google"/>{t('使用 Google 登录')}</button>}
          {(view.password || view.register) && <form onSubmit={event => { void submitAccount(event) }}>
            <label className="web-login-label" htmlFor="web-login-account">{t('账号或邮箱')}</label>
            <div className="web-login-field">
              <input ref={firstField} id="web-login-account" name="username" type="text" value={account} autoComplete="username" spellCheck={false} autoCapitalize="off"
                aria-invalid={!!notice} aria-describedby={describedBy} onChange={event => setAccount(event.target.value)} disabled={busy} />
            </div>
            <label className="web-login-label" htmlFor="web-login-password">{t('密码')}</label>
            <div className="web-login-field">
              <input id="web-login-password" name="password" type={passwordShown ? 'text' : 'password'} value={password}
                autoComplete={view.register ? 'new-password' : 'current-password'} spellCheck={false} aria-invalid={!!notice} aria-describedby={describedBy}
                onChange={event => setPassword(event.target.value)} disabled={busy} />
              <RevealButton revealed={passwordShown} disabled={busy} label={passwordShown ? t('隐藏密码') : t('显示密码')} onToggle={() => setPasswordShown(value => !value)} />
            </div>
            {view.register && <>
              <label className="web-login-label" htmlFor="web-login-password-confirm">{t('再输一次密码')}</label>
              <div className="web-login-field">
                <input id="web-login-password-confirm" name="password-confirm" type={passwordShown ? 'text' : 'password'} value={confirmation}
                  autoComplete="new-password" spellCheck={false} aria-describedby={describedBy} onChange={event => setConfirmation(event.target.value)} disabled={busy} />
              </div>
            </>}
            <button className="web-login-submit" type="submit" disabled={busy}>{pending === 'invite' ? t('正在注册…') : busy ? t('正在登录…') : view.register ? t('注册并登录') : t('登录')}</button>
            {!view.register && <p className="web-login-help">{authStatus?.mailEnabled && onForgotPassword
              ? <button type="button" disabled={busy} onClick={onForgotPassword}>{mailText('忘记密码？')}</button>
              : mailText('请联系管理员重置密码')}</p>}
            {view.invited && view.password && <p className="web-login-help">
              <button type="button" disabled={busy} onClick={() => { switchForm(); setPreferSignIn(view.register) }}>{view.register ? t('已有账号？用密码登录') : t('加入工作空间')}</button>
            </p>}
          </form>}
        </>}
        {view.kind !== 'pending' && notice && <div id="web-login-error" className="web-login-error" role="alert">
          <p>{t(notice.text)}</p>{notice.diagnostic && <small>{t('诊断详情')} · {notice.diagnostic}</small>}
        </div>}
        {view.canSwitch && <p className="web-login-help"><button type="button" data-testid="web-login-switch-token" disabled={busy} onClick={() => { switchForm(); setPreferToken(view.kind !== 'token') }}>
          {view.kind === 'token' ? t('返回账号登录') : t('使用管理员令牌')}
        </button></p>}
      </section>
    </div>
  </main>
}
