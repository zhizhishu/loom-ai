import { afterEach, describe, expect, it } from 'vitest'
import { assertApplied } from './member-runtime-commands'
import { changeInterfaceLanguage, uiAttribute } from './interface-language'
import { languageTestApi } from './interface-language-test-api'
import type { StoredCommandResult } from '@contracts'

afterEach(async () => { await changeInterfaceLanguage(languageTestApi, 'zh-CN') })
import { presentErrorMessage, readErrorMessage } from './error-message'

describe('error presentation', () => {
  it('keeps extraction unchanged and gives a known refusal a next step', () => {
    const error = { message: '拒绝：pi_purge_requires_file_grant' }
    expect(readErrorMessage(error)).toBe(error.message)
    expect(presentErrorMessage(readErrorMessage(error))).toBe('当前文件权限设置不支持保存补充设定，请在“文件与任务权限”中选择受限的工作目录权限。')
  })

  it.each(['zh-CN', 'en'] as const)('preserves the actual server refusal and next step in %s', async language => {
    await changeInterfaceLanguage(languageTestApi, language)
    let failure: unknown
    try {
      assertApplied({ status: 'rejected', code: 'pi_purge_requires_file_grant', payload: {} } as StoredCommandResult)
    } catch (error) { failure = error }
    const original = readErrorMessage(failure)
    expect(original).toContain('Pi Purge')
    const presented = uiAttribute(presentErrorMessage(original))
    expect(presented).toBe(language === 'en'
      ? 'Additional instructions were not saved. Your input is preserved. Choose a restricted workspace permission under File and task permissions.'
      : '补充设定未保存，填写内容已保留。请在“文件与任务权限”中选择受限的工作目录权限。')
    expect(readErrorMessage(failure)).toBe(original)
    expect(presentErrorMessage('Before enabling Pi Purge, set workspace file permissions. Nothing was saved; your input is preserved.')).toBe(presentErrorMessage(original))
  })

  it('does not guess success or failure for an unknown technical outcome', () => {
    expect(presentErrorMessage('保存未完成：runtime_unavailable')).toBe('操作结果未确认，请重新读取后核对。')
    expect(presentErrorMessage('Core 正在重启')).toBe('操作结果未确认，请重新读取后核对。')
    expect(presentErrorMessage('请求已过期')).toBe('请求已过期')
  })
})

describe('readErrorMessage', () => {
  it.each([
    [new Error('local failure'), 'local failure'],
    [{ code: 'full_core_unavailable', message: 'Core 正在重启', retryable: true }, 'Core 正在重启'],
    [{ message: '' }, ''],
    ['plain failure', 'plain failure'],
    [null, 'null'],
    [undefined, 'undefined'],
    [{ message: 42 }, '[object Object]']
  ])('reads messages without relying on Error identity (%s)', (error, expected) => {
    expect(readErrorMessage(error)).toBe(expected)
  })

  it('preserves caller-specific fallbacks without replacing structured messages', () => {
    expect(readErrorMessage(null, '请求失败')).toBe('请求失败')
    expect(readErrorMessage({}, null)).toBeNull()
    expect(readErrorMessage({ message: '请求已过期' }, '请求失败')).toBe('请求已过期')
  })
})
