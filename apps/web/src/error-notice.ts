import { presentErrorMessage, readErrorMessage } from '../../desktop/src/renderer/src/error-message'

/** 账号页与管理台共用的错误展示：正文只放已知原因 + 下一步，原始 code/HTTP 状态只进“诊断详情”。
 *  复用桌面端既有的 `readErrorMessage` / `presentErrorMessage`，不另造一套错误类型或展示框架。
 *  `HttpRequestError` 本身就带 `code`/`status`；别的异常没有就不编。 */
export type ErrorNotice = { text: string; diagnostic?: string }

export function errorNotice(cause: unknown, fallback: string): ErrorNotice {
  const raw = readErrorMessage(cause, fallback)
  const text = presentErrorMessage(raw)
  const record = cause && typeof cause === 'object' ? cause as { code?: unknown; status?: unknown } : null
  const code = typeof record?.code === 'string' && record.code ? record.code : ''
  const status = typeof record?.status === 'number' && record.status > 0 ? `HTTP ${record.status}` : ''
  const parts = [text === raw ? '' : raw, code, status].filter(Boolean)
  return { text, ...(parts.length ? { diagnostic: parts.join(' · ') } : {}) }
}
