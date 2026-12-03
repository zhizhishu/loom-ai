/** Error instances and contextBridge-safe failure objects share a string message. */
export function readErrorMessage(error: unknown): string
export function readErrorMessage<Fallback extends string | null>(error: unknown, fallback: Fallback): string | Fallback
export function readErrorMessage(error: unknown, fallback?: string | null): string | null {
  if (typeof error === 'object' && error !== null && 'message' in error
    && typeof error.message === 'string') {
    return error.message
  }
  return fallback === undefined ? String(error) : fallback
}

/** Presentation only: callers retain the original message in diagnostic details. */
export function presentErrorMessage(message: string): string {
  if (message === '这个助手的运行端还未接入电脑工具，请先选择已支持的运行端。') return '这个助手的 AI 引擎暂不支持电脑操作，请选择已支持的 AI 引擎。'
  if (message.startsWith('启用 Pi Purge 前，请先设置助手的工作目录文件权限。')
    || message.startsWith('Before enabling Pi Purge,')) {
    return '补充设定未保存，填写内容已保留。请在“文件与任务权限”中选择受限的工作目录权限。'
  }
  if (message.includes('pi_purge_requires_file_grant')) return '当前文件权限设置不支持保存补充设定，请在“文件与任务权限”中选择受限的工作目录权限。'
  if (/\b(?:Host|Core|Node|runtimes?|Pi Purge|Append)\b|运行端|执行引擎|\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/u.test(message)) {
    return '操作结果未确认，请重新读取后核对。'
  }
  return message
}
