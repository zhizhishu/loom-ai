import { describe, expect, it } from 'vitest'
import { HttpRequestError } from './client'
import { errorNotice } from './error-notice'

/* 错误展示的边界：正文只放已知原因 + 下一步，原始 code/HTTP 状态只进“诊断详情”。
 * 复用桌面端 presentErrorMessage 的兜底，不丢 code，也不把它当正文。 */
describe('错误展示：原因 + 下一步进正文，原始 code 进诊断', () => {
  it('HttpRequestError 的人话正文保持不变，code 与状态进诊断', () => {
    const notice = errorNotice(new HttpRequestError(409, 'identity_credential_already_bound'), '回退文案。')
    expect(notice.text).toBe('这个登录账号已被其他账号使用，请换一个。')
    expect(notice.diagnostic).toBe('identity_credential_already_bound · HTTP 409')
  })

  it('未映射的原始码不留在正文，原始码与原始消息都进诊断', () => {
    const notice = errorNotice(new HttpRequestError(0, 'some_unmapped_code'), '回退文案。')
    expect(notice.text).toBe('操作结果未确认，请重新读取后核对。')
    expect(notice.text).not.toContain('some_unmapped_code')
    expect(notice.diagnostic).toContain('some_unmapped_code')
  })

  it('普通异常与非异常都没有 code 就不编诊断', () => {
    expect(errorNotice({}, '读取管理数据失败。')).toEqual({ text: '读取管理数据失败。' })
    expect(errorNotice(new Error('服务连接已中断，请恢复连接后重试。'), '读取管理数据失败。'))
      .toEqual({ text: '服务连接已中断，请恢复连接后重试。' })
  })
})
