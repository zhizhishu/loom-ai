// Adapted from Mikka@1cdc45758a92fa0c0e334d5f02c08ce5d67b1943 components/auth/reset-password-form.tsx (MIT).
import { useRef, useState, type FormEvent } from 'react'
import { LoomMark } from '../../desktop/src/renderer/src/loom-native/Avatar'
import type { AuthMailLink } from './EmailRequestPage'
import { authMailError, useAuthMailText } from './auth-mail-copy'

export function newPasswordProblem(password: string, confirmation: string): string {
  if (Array.from(password).length < 12 || new TextEncoder().encode(password).length > 256) return '新密码至少 12 个字符，最多 256 个 UTF-8 字节。'
  return password === confirmation ? '' : '两次输入的密码不一致。'
}

export function ResetPasswordPage({ link, reset, onLogin, onRequest }: {
  link: AuthMailLink
  reset(token: string, password: string): Promise<void>
  onLogin(): void
  onRequest(): void
}) {
  const t = useAuthMailText()
  const acting = useRef(false)
  const [stage, setStage] = useState<'form' | 'invalid' | 'done'>(link.token ? 'form' : 'invalid')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!link.token || acting.current) return
    const form = event.currentTarget
    const data = new FormData(form)
    const password = String(data.get('password') ?? '')
    const problem = newPasswordProblem(password, String(data.get('confirmation') ?? ''))
    if (problem) { setError(problem); return }
    acting.current = true; setPending(true); setError('')
    try {
      await reset(link.token, password)
      link.token = null; form.reset(); setStage('done')
    } catch (cause) {
      setError(authMailError(cause))
      if (cause && typeof cause === 'object' && 'code' in cause && cause.code === 'identity_link_invalid') {
        link.token = null; form.reset(); setStage('invalid')
      }
    } finally { acting.current = false; setPending(false) }
  }
  return <main className="web-login-overlay"><div className="web-login-stage">
    <section className="web-login" aria-labelledby="reset-title">
      <header className="web-login-identity"><div className="web-login-mark"><LoomMark/></div><h1 id="reset-title">{t('设置新密码')}</h1></header>
      {stage === 'done' ? <p role="status" className="web-login-help">{t('密码已更新，所有已登录的设备均需重新登录。')}</p>
        : stage === 'invalid' ? <><p role="alert" className="web-login-error">{t('链接无效、已过期或已使用，请重新获取。')}</p>
          <button className="web-login-submit" type="button" onClick={onRequest}>{t('重新获取链接')}</button></>
          : <form onSubmit={event => { void submit(event) }} aria-busy={pending}>
            <p className="web-login-help">{t('新密码至少 12 个字符，最多 256 个 UTF-8 字节。')}</p>
            <label className="web-login-label" htmlFor="reset-password">{t('新密码')}</label>
            <div className="web-login-field"><input id="reset-password" name="password" type="password" autoComplete="new-password" required disabled={pending}/></div>
            <label className="web-login-label" htmlFor="reset-confirmation">{t('确认新密码')}</label>
            <div className="web-login-field"><input id="reset-confirmation" name="confirmation" type="password" autoComplete="new-password" required disabled={pending}/></div>
            {error && <p role="alert" className="web-login-error">{t(error)}</p>}
            <button className="web-login-submit" type="submit" disabled={pending}>{t(pending ? '正在提交…' : '保存新密码')}</button>
          </form>}
      <p className="web-login-help"><button type="button" disabled={pending} onClick={onLogin}>{t('返回登录')}</button></p>
    </section>
  </div></main>
}
