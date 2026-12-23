// Shared by the reset page and the account page; keep it free of UI imports.
export function newPasswordProblem(password: string, confirmation: string): string {
  if (Array.from(password).length < 12 || new TextEncoder().encode(password).length > 256) return '新密码至少 12 个字符，最多 256 个 UTF-8 字节。'
  return password === confirmation ? '' : '两次输入的密码不一致。'
}
