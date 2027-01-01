import { it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { WebLogin, resolveLoginView, type AuthStatus, type WebLoginProps } from './WebLogin'
import { EmailRequestPage } from './EmailRequestPage'

it('a6_portal keeps legacy dialogs inside the viewport', () => {
  const css = readFileSync('apps/web/src/web-portal-compat.css', 'utf8')
  const block = (s: string) => css.slice(css.indexOf(s)).split('}')[0]
  const overlay = block(':where(body > .dialog-overlay')
  const dlg = block(':where(body > .dialog-content.app-dialog')
  const glyph = block(':where(.dialog-glyph)')
  for (const rule of [overlay, dlg]) expect(rule).toContain('position: fixed')
  expect(dlg).toContain('max-height: calc(100dvh - 24px)')
  expect(dlg).toContain('overflow: auto')
  for (const dim of ['width', 'height']) expect(glyph).toContain(`${dim}: 16px`)
  const width = Number(dlg.match(/width: min\((\d+)px, calc\(100vw - 24px\)\)/)?.[1])
  for (const vp of [320, 390, 768, 1440]) expect(Math.min(width, vp - 24)).toBeLessThan(vp)
  expect(css).toContain('--wp-scheme: light')
  expect(css).toContain('--wp-scheme: dark')
})

it('centres the adaptive login without reserving an extra viewport footer', () => {
  const css = readFileSync('apps/web/src/native-entry.css', 'utf8')
  expect(css).toContain('height: var(--ln-visual-viewport-height, 100dvh)')
  expect(css).toContain('margin-block: auto')
  expect(css).not.toContain('calc(100% - 64px)')
})

const personal: AuthStatus = {
  deployment: 'personal', providers: { github: false, google: false }, allowMemberLogin: false,
  bootstrapLocked: false, ownerGithubBound: false, ownerGithubRequired: false
}
const props: WebLoginProps = {
  status: null, error: null, hostKind: 'server', authStatus: personal, onLogin: () => {}, onOAuthLogin: () => {},
  onRedeemInvite: async () => {}, onPasswordLogin: async () => {},
  languageApi: {
    getInterfaceLanguage: async () => { throw new Error('unused') },
    setInterfaceLanguagePreference: async () => { throw new Error('unused') },
    onInterfaceLanguageChanged: () => () => {}
  }
}
const login = (overrides: Partial<WebLoginProps>) => renderToStaticMarkup(createElement(WebLogin, { ...props, ...overrides }))

it('never flashes forms during recovery and exposes only the token on locked personal hosts', () => {
  for (const pending of [login({ authStatus: null }), login({ status: 'restoring' }), login({ status: 'scanning' })]) {
    expect(pending).toContain('role="status"')
    expect(pending).not.toContain('<form')
  }
  const html = login({})
  expect(html.match(/id="administrator-token"/g)).toHaveLength(1)
  expect(html.match(/type="submit"/g)).toHaveLength(1)
  expect(html).not.toMatch(/web-login-provider|web-login-account|<details|GitHub|Google/)
})

it('prioritises owner claim, then invite and enabled account methods, without stacking login forms', () => {
  const authStatus: AuthStatus = { ...personal, providers: { github: true }, allowMemberLogin: true }
  const account = login({ authStatus })
  expect(account).toContain('web-login-account')
  expect(account).toContain('GitHub')
  expect(account).not.toMatch(/Google|administrator-token/)
  expect(resolveLoginView({ ...props, authStatus }, true).kind).toBe('token')
  expect(resolveLoginView({ ...props, authStatus: { ...authStatus, deployment: 'server' } }, true).kind).toBe('account')
  const invite = login({ inviteToken: 'private-invite' })
  expect(invite).toContain('web-login-password-confirm')
  expect(invite).not.toContain('private-invite')
  const blocked = login({ authStatus: { ...personal, deployment: 'server', lockdownActive: true, providers: { github: true } }, inviteToken: 'private-invite' })
  expect(blocked).not.toMatch(/web-login-password-confirm|web-login-provider|private-invite/)
  const oauth = login({ authStatus: { ...authStatus, memberLogin: { password: false, google: true }, providers: { google: true } } })
  expect(oauth).toContain('Google')
  expect(oauth).not.toMatch(/web-login-account|administrator-token|GitHub/)
  const claim = login({ authStatus: { ...authStatus, ownerClaimRequired: true, hasBootstrapCode: true }, inviteToken: 'private-invite' })
  expect(claim).toContain('web-login-code')
  expect(claim).not.toMatch(/web-login-account|administrator-token/)
})

it('hides the mail request form until enabled without blocking an existing verification link', () => {
  const mail = (kind: 'forgot' | 'verify', mailEnabled: boolean | null) => renderToStaticMarkup(createElement(EmailRequestPage, {
    link: { kind, token: kind === 'verify' ? 'private-token' : null }, mailEnabled, request: async () => {}, verify: async () => {}, onLogin: () => {}
  }))
  expect(mail('forgot', false)).not.toContain('<form')
  expect(mail('forgot', null)).not.toContain('<form')
  expect(mail('forgot', true)).toContain('recovery-email')
  expect(mail('verify', false)).toContain('<form')
})
