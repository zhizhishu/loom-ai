import { useInterfaceLanguage, useUiText } from '../../desktop/src/renderer/src/interface-language'

// Isolated Web auth copy: explicit call-site English, without changing the shared catalog.
const english: Readonly<Record<string, string>> = {
  '重置密码': 'Reset password',
  '发送重置链接': 'Send reset link',
  '忘记密码？': 'Forgot password?',
  '请联系管理员重置密码': 'Contact your administrator to reset your password',
  '邮箱': 'Email',
  '如果这个邮箱注册过，我们已发送邮件。此提示不代表邮件已送达。': 'If this email is registered, we have sent an email. This message does not confirm delivery.',
  '如果你使用 GitHub/Google 注册，请使用 GitHub/Google 登录。': 'If you signed up with GitHub/Google, sign in with GitHub/Google.',
  '重新发送': 'Resend',
  '返回登录': 'Back to sign in',
  '设置新密码': 'Set a new password',
  '新密码至少 12 个字符，最多 256 个 UTF-8 字节。': 'Use at least 12 characters and at most 256 UTF-8 bytes.',
  '新密码': 'New password',
  '确认新密码': 'Confirm new password',
  '保存新密码': 'Save new password',
  '两次输入的密码不一致。': 'The passwords do not match.',
  '密码已更新，所有已登录的设备均需重新登录。': 'Password updated. All signed-in devices must sign in again.',
  '链接无效、已过期或已使用，请重新获取。': 'This link is invalid, expired or already used. Request a new one.',
  '重新获取链接': 'Request a new link',
  '验证邮箱': 'Verify email',
  '邮箱已验证。': 'Email verified.',
  '正在读取邮件服务…': 'Checking email availability…',
  '正在提交…': 'Submitting…',
  '暂时无法连接，请检查网络后重试。': 'Unable to connect. Check your network and try again.',
  '请求超时，请重试。': 'The request timed out. Try again.',
  '邮件服务暂不可用，请联系管理员。': 'Email is unavailable. Contact your administrator.',
  '邮件没有发送成功，请稍后重试。': 'The email could not be sent. Try again later.',
  '输入无效，请检查后重试。': 'Invalid input. Check it and try again.',
  '请求未完成，请稍后重试。': 'The request could not be completed. Try again later.',
  '{0} 秒后可重试': 'Try again in {0} seconds',
  '已验证': 'Verified',
  '尚未验证': 'Not verified',
  '没有可验证的邮箱': 'No email to verify',
  '重新发送验证邮件': 'Resend verification email',
  '验证邮件已发送；此提示不代表邮件已送达。': 'Verification email sent; this does not confirm delivery.',
  '发送过于频繁，请稍后重试。': 'Too many requests. Try again later.',
  '发一封测试邮件': 'Send a test email',
  '测试收件邮箱': 'Test recipient email',
  '测试邮件已由发信服务接受；请检查收件箱。': 'The mail service accepted the test email. Check your inbox.',
}

export function useAuthMailText() {
  const t = useUiText()
  const language = useInterfaceLanguage()
  return (chinese: string, ...values: Array<string | number>): string =>
    t(language === 'en' ? english[chinese] ?? chinese : chinese, ...values)
}

export function authMailError(cause: unknown): string {
  const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined
  if (code === 'identity_link_invalid') return '链接无效、已过期或已使用，请重新获取。'
  if (code === 'identity_invalid_input') return '输入无效，请检查后重试。'
  if (code === 'identity_rate_limited') return '发送过于频繁，请稍后重试。'
  if (code === 'identity_mail_unavailable') return '邮件服务暂不可用，请联系管理员。'
  if (code === 'mail_delivery_failed') return '邮件没有发送成功，请稍后重试。'
  if (cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError')) return '请求超时，请重试。'
  if (cause instanceof TypeError || code === 'auth_mail_connection') return '暂时无法连接，请检查网络后重试。'
  return '请求未完成，请稍后重试。'
}
