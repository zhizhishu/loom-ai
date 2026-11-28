import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { NotificationPushSettings } from './NotificationPushSettings'
import {
  barkServerFromInput,
  pushDeliveryEntriesFromUnknown,
  pushStatusFromUnknown,
  pushTestOutcomeFromUnknown,
  type PushNotificationPort
} from './push-notification-contract'

const sectionSource = readFileSync(
  fileURLToPath(new URL('./NotificationPushSettings.tsx', import.meta.url)),
  'utf8'
)

function port(): PushNotificationPort {
  return {
    status: async () => { throw new Error('not read in static markup') },
    subscribe: async () => { throw new Error('not read in static markup') },
    unsubscribe: async () => { throw new Error('not read in static markup') },
    saveBark: async () => { throw new Error('not read in static markup') },
    sendTest: async () => ({ ok: true, results: [] }),
    ledger: async () => []
  }
}

describe('push status contract', () => {
  it('keeps the Host answer and defaults only display fields', () => {
    expect(pushStatusFromUnknown({}, true)).toEqual({
      webPushEnabled: false,
      applicationServerKey: null,
      subscriptionCount: 0,
      thisDeviceSubscribed: false,
      bark: { server: null, keyConfigured: false },
      browserSupportsPush: true
    })
    expect(pushStatusFromUnknown({
      webPushEnabled: true,
      applicationServerKey: 'AQAB',
      subscriptionCount: 2,
      thisDeviceSubscribed: true,
      bark: { server: 'https://api.day.app', keyConfigured: true }
    }, true)).toMatchObject({ webPushEnabled: true, subscriptionCount: 2, thisDeviceSubscribed: true })
  })

  it('rejects an answer from a different contract instead of guessing', () => {
    expect(() => pushStatusFromUnknown(null, true)).toThrow('推送状态与当前客户端不兼容，请更新后重试。')
    expect(() => pushStatusFromUnknown('ok', true)).toThrow()
  })

  it('reads delivery entries and per-channel test outcomes without inventing rows', () => {
    expect(pushDeliveryEntriesFromUnknown({
      entries: [{ at: '2026-01-01T00:00:00Z', channel: 'bark', event: 'task_completed', status: 'delivered', detail: null }]
    })).toEqual([{ at: '2026-01-01T00:00:00Z', channel: 'bark', event: 'task_completed', status: 'delivered', detail: null }])
    expect(pushDeliveryEntriesFromUnknown(null)).toEqual([])
    expect(pushTestOutcomeFromUnknown({ ok: true, detail: 'sent' }))
      .toEqual({ ok: true, results: [{ channel: null, ok: true, skipped: false, detail: 'sent' }] })
    expect(pushTestOutcomeFromUnknown({ results: [{ channel: 'bark', ok: true, skipped: true }] }))
      .toEqual({ ok: true, results: [{ channel: 'bark', ok: true, skipped: true, detail: null }] })
    expect(pushTestOutcomeFromUnknown({ result: 'sent' })).toEqual({ ok: false, results: [] })
  })
})

describe('bark server input', () => {
  it('normalises a pasted server address and drops a trailing slash', () => {
    expect(barkServerFromInput('  https://api.day.app/  ')).toEqual({ server: 'https://api.day.app', error: null })
    expect(barkServerFromInput('https://192.168.1.9:8443/bark')).toEqual({ server: 'https://192.168.1.9:8443/bark', error: null })
    expect(barkServerFromInput('')).toEqual({ server: null, error: null })
  })

  it('refuses an incomplete address, a non-https scheme and a key hidden in the URL', () => {
    expect(barkServerFromInput('api.day.app').error).toContain('格式不正确')
    expect(barkServerFromInput('ftp://api.day.app').error).toContain('https://')
    // The Host refuses a plain-HTTP Bark server too: the device key travels in
    // that request, so a public host is no exception.
    expect(barkServerFromInput('http://api.day.app')).toEqual({ server: null, error: expect.stringContaining('https://') })
    expect(barkServerFromInput('http://192.168.1.9:8080/bark')).toEqual({ server: null, error: expect.stringContaining('https://') })
    expect(barkServerFromInput('https://user:secret@api.day.app').error).toContain('请勿把 key 写在服务器地址里')
  })
})

describe('push section markup', () => {
  it('renders the section heading and never pre-renders a stored key', () => {
    const markup = renderToStaticMarkup(createElement(NotificationPushSettings, { port: port() }))

    expect(markup).toContain('aria-label="设备推送设置"')
    expect(markup).toContain('>设备推送</h2>')
    expect(markup).toContain('正在读取推送状态…')
    // Before the Host answers, no credential field exists at all.
    expect(markup).not.toContain('<input')
    expect(markup).not.toContain('value=')
  })

  it('describes the key as process-memory only, never as encrypted at rest', () => {
    // The rendered note only exists after the Host answers, so the section's own
    // copy is the source of truth for the wording.
    const note = 'key 只在这次保存时提交给服务端，存放在服务端进程内存中（不落盘、不写日志、保存后也不会读回）；服务端重启后需要重新填写。'

    expect(sectionSource).toContain(note)
    expect(sectionSource).not.toContain('加密保存')
  })
})
