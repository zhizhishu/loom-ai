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
  '已提交，请检查收件箱。': 'Accepted. Please check your inbox.',
  '当前版本不支持配置发信邮箱。': 'Mail settings are not available in this version.',
  '发信方式': 'Delivery method',
  'SMTP 邮箱': 'SMTP',
  '自动': 'Automatic',
  '由服务器环境变量管理，仅可查看。': 'Managed by server environment variables. Read only.',
  '优先使用 SMTP，发送失败后改用 HTTP API。': 'Use SMTP first, then HTTP API if sending fails.',
  '发件人': 'From',
  'SMTP 服务器': 'SMTP server',
  '加密方式': 'Encryption',
  '端口': 'Port',
  '用户名': 'Username',
  '密码或授权码': 'Password or app password',
  '已设置，留空保留': 'Saved. Leave blank to keep it',
  'API 地址': 'API URL',
  'API 密钥': 'API key',
  '保存发信配置': 'Save mail settings',
  '先保存发信配置后再测试': 'Save your mail settings before testing.',
  '请先在服务器设置公开访问地址。': 'Set a public address on the server first.',
  '发信配置不完整，请检查发件人、服务器和凭据。': 'Check the sender, server and credentials.',
  '请重新填写新服务器的密码或密钥。': 'Enter the password or API key for the new server.',
  '无法读写发信配置，请检查服务器密钥和文件权限。': 'Check the server encryption key and file permissions.',
}

export function useAuthMailText() {
  const t = useUiText()
  const language = useInterfaceLanguage()
  return (chinese: string, ...values: Array<string | number>): string =>
    t(language === 'en' ? english[chinese] ?? chinese : chinese, ...values)
}

export function authMailError(cause: unknown): string {
  const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined
  if (code === 'mail_config_invalid') return '发信配置不完整，请检查发件人、服务器和凭据。'
  if (code === 'mail_config_reenter') return '请重新填写新服务器的密码或密钥。'
  if (code === 'mail_config_env') return '由服务器环境变量管理，仅可查看。'
  if (code === 'mail_config_storage') return '无法读写发信配置，请检查服务器密钥和文件权限。'
  if (code === 'identity_link_invalid') return '链接无效、已过期或已使用，请重新获取。'
  if (code === 'identity_invalid_input') return '输入无效，请检查后重试。'
  if (code === 'identity_rate_limited') return '发送过于频繁，请稍后重试。'
  if (code === 'identity_mail_unavailable') return '邮件服务暂不可用，请联系管理员。'
  if (code === 'mail_delivery_failed') return '邮件没有发送成功，请稍后重试。'
  if (cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError')) return '请求超时，请重试。'
  if (cause instanceof TypeError || code === 'auth_mail_connection') return '暂时无法连接，请检查网络后重试。'
  return '请求未完成，请稍后重试。'
}

export function newPasswordProblem(password: string, confirmation: string): string {
  if (Array.from(password).length < 12 || new TextEncoder().encode(password).length > 256) return '新密码至少 12 个字符，最多 256 个 UTF-8 字节。'
  return password === confirmation ? '' : '两次输入的密码不一致。'
}
