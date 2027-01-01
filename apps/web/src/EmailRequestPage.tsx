// Adapted from Mikka@1cdc45758a92fa0c0e334d5f02c08ce5d67b1943 components/auth/email-request-form.tsx (MIT).
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { LoomMark } from '../../desktop/src/renderer/src/loom-native/Avatar'
import { authMailError, useAuthMailText } from './auth-mail-copy'

export type AuthMailLink = { kind: 'forgot' | 'reset' | 'verify'; token: string | null }

/** Called outside React/StrictMode, before session recovery or the first render. */
export function takeAuthMailLink(location: Pick<Location, 'hash' | 'pathname' | 'search'>,
  history: Pick<History, 'state' | 'replaceState'>): AuthMailLink | null {
  if (location.hash === '#forgot-password') return { kind: 'forgot', token: null }
  const params = new URLSearchParams(location.hash.slice(1))
  const reset = params.getAll('reset-token')
  const verify = params.getAll('verify-token')
  if (!reset.length && !verify.length) return null
  params.delete('reset-token'); params.delete('verify-token')
  const hash = params.toString()
  history.replaceState(history.state, '', location.pathname + location.search + (hash ? `#${hash}` : ''))
  const values = reset.length ? reset : verify
  return { kind: reset.length ? 'reset' : 'verify', token: values.length === 1 && !(reset.length && verify.length) ? values[0].trim() || null : null }
}

export function EmailRequestPage({ link, mailEnabled, request, verify, onLogin }: {
  link: AuthMailLink
  mailEnabled: boolean | null
  request(email: string): Promise<void>
  verify(token: string): Promise<void>
  onLogin(): void
}) {
  const t = useAuthMailText()
  const acting = useRef(false)
  const [pending, setPending] = useState(false)
  const [processed, setProcessed] = useState(false)
  const [error, setError] = useState('')
  const [cooldown, setCooldown] = useState(0)
  useEffect(() => {
    if (cooldown <= 0) return
    const timer = setTimeout(() => setCooldown(value => Math.max(0, value - 1)), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])
  const verification = link.kind === 'verify'
  const [invalid, setInvalid] = useState(verification && !link.token)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (acting.current || (!verification && (mailEnabled !== true || cooldown > 0))) return
    const email = String(new FormData(event.currentTarget).get('email') ?? '').trim()
    if (verification && !link.token) return
    acting.current = true; setPending(true); setError('')
    try {
      if (verification) { await verify(link.token!); link.token = null }
      else await request(email)
      setProcessed(true)
      if (!verification) setCooldown(60)
    } catch (cause) {
      setError(authMailError(cause))
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 'identity_link_invalid') {
        link.token = null; setInvalid(true)
      }
    } finally { acting.current = false; setPending(false) }
  }

  return <main className="web-login-overlay"><div className="web-login-stage">
    <section className="web-login" aria-labelledby="auth-mail-title">
      <header className="web-login-identity"><div className="web-login-mark"><LoomMark/></div>
        <h1 id="auth-mail-title">{t(verification ? '验证邮箱' : '重置密码')}</h1>
      </header>
      {processed && <p role="status" className="web-login-help">{t(verification ? '邮箱已验证。' : '如果这个邮箱注册过，我们已发送邮件。此提示不代表邮件已送达。')}</p>}
      {invalid ? <p role="alert" className="web-login-error">{t('链接无效、已过期或已使用，请重新获取。')}</p>
        : (verification ? !processed : mailEnabled === true) && <form onSubmit={event => { void submit(event) }} aria-busy={pending}>
          {!verification && <><label className="web-login-label" htmlFor="recovery-email">{t('邮箱')}</label>
            <div className="web-login-field"><input id="recovery-email" name="email" type="email" autoComplete="email" required disabled={pending} /></div></>}
          {error && <p role="alert" className="web-login-error">{t(error)}</p>}
          <button className="web-login-submit" type="submit" disabled={pending || (!verification && (mailEnabled !== true || cooldown > 0))}>
            {cooldown > 0 ? t('{0} 秒后可重试', cooldown) : t(pending ? '正在提交…' : verification ? '验证邮箱' : processed ? '重新发送' : '发送重置链接')}</button>
        </form>}
      {!verification && <>
        {mailEnabled === null && <p className="web-login-help" role="status">{t('正在读取邮件服务…')}</p>}
        {mailEnabled === false && <p className="web-login-help">{t('请联系管理员重置密码')}</p>}
        {mailEnabled && <p className="web-login-help">{t('如果你使用 GitHub/Google 注册，请使用 GitHub/Google 登录。')}</p>}
      </>}
      <p className="web-login-help"><button type="button" disabled={pending} onClick={onLogin}>{t('返回登录')}</button></p>
    </section>
  </div></main>
}
