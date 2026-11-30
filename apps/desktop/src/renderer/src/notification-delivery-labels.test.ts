import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { changeInterfaceLanguage } from './interface-language'
import { languageTestApi } from './interface-language-test-api'
import { deliveryStatusLabel, detailLabel } from './NotificationPushSettings'

beforeEach(async () => { await changeInterfaceLanguage(languageTestApi, 'zh-CN') })
afterEach(async () => { await changeInterfaceLanguage(languageTestApi, 'zh-CN') })

describe('notification delivery presentation', () => {
  it('translates real backend statuses without changing their protocol values', () => {
    expect(['queued', 'skipped', 'failed', 'delivered'].map(deliveryStatusLabel))
      .toEqual(['已排队', '已跳过', '发送失败', '已送达'])
    expect(detailLabel('push_not_configured')).toBe('未配置推送通道')
    expect(detailLabel('queued')).toBe('已排队')
  })

  it('preserves unknown statuses and details, including object property names', () => {
    for (const value of ['sent', 'provider_pending', 'constructor', '__proto__', 'toString']) {
      expect(deliveryStatusLabel(value)).toBe(value)
      expect(detailLabel(value)).toBe(value)
    }
    expect(detailLabel(null)).toBeNull()
    expect(detailLabel('')).toBeNull()
  })

  it('uses the existing locale for known values when English is selected', async () => {
    await changeInterfaceLanguage(languageTestApi, 'en')
    expect(deliveryStatusLabel('delivered')).toBe('Delivered')
    expect(deliveryStatusLabel('queued')).toBe('Queued')
    expect(detailLabel('push_not_configured')).toBe('No push channel configured')
  })
})
