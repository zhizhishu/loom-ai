import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createBrowserPushNotifications,
  decodeApplicationServerKey,
  PUSH_OPERATIONS,
  PUSH_SERVICE_WORKER_URL
} from './push-notifications'

const endpoint = 'https://push.example.test/subscription/abc'

function pushSubscription(overrides: { endpoint?: string; keys?: Record<string, string> | undefined } = {}) {
  const json = {
    endpoint: overrides.endpoint ?? endpoint,
    expirationTime: null,
    keys: overrides.keys ?? { p256dh: 'p256dh-value', auth: 'auth-value' }
  }
  return {
    endpoint: json.endpoint,
    toJSON: () => json,
    unsubscribe: async () => { calls.push('browser.unsubscribe'); return true }
  } as unknown as PushSubscription
}

const calls: unknown[] = []

function browser(options: { subscribed?: boolean; permission?: string } = {}) {
  const subscription = pushSubscription()
  const registration = {
    pushManager: {
      getSubscription: async () => (options.subscribed ? subscription : null),
      subscribe: async (input: PushSubscriptionOptionsInit) => { calls.push(['subscribe', input]); return subscription }
    }
  }
  class FakePushManager {}
  vi.stubGlobal('navigator', { serviceWorker: { register: async (url: string) => { calls.push(['register', url]); return registration } } })
  vi.stubGlobal('PushManager', FakePushManager)
  vi.stubGlobal('Notification', { permission: options.permission ?? 'granted', requestPermission: async () => options.permission ?? 'granted' })
  return { registration, subscription }
}

function transport(responses: Record<string, unknown> = {}) {
  const requests: Array<{ operation: string; params: unknown }> = []
  const request = async <T,>(operation: string, params?: unknown): Promise<T> => {
    requests.push({ operation, params })
    const value = operation in responses ? responses[operation] : {}
    if (value instanceof Error) throw value
    return value as T
  }
  return { requests, request: request as never }
}

const STATUS = {
  webPushEnabled: true,
  applicationServerKey: 'AQAB',
  subscriptionCount: 1,
  thisDeviceSubscribed: false,
  bark: { server: 'https://api.day.app', keyConfigured: true }
}

afterEach(() => {
  calls.length = 0
  vi.unstubAllGlobals()
})

describe('push service worker', () => {
  const source = readFileSync(new URL('../public/push-sw.js', import.meta.url), 'utf8')

  it('shows one notification per push and carries the deep link in the payload data', () => {
    expect(source).toContain("self.addEventListener('push'")
    expect(source).toContain('self.registration.showNotification(title, options)')
    expect(source).toContain("data: { url: deepLinkOf(payload.url) }")
  })

  it('opens only the deep link on click and owns nothing else', () => {
    expect(source).toContain("self.addEventListener('notificationclick'")
    expect(source).toContain('self.clients.openWindow(url)')
    // No focus/reuse policy, no caching layer and no network interception.
    expect(source).not.toContain('matchAll')
    expect(source).not.toContain('focus(')
    expect(source).not.toContain("addEventListener('fetch'")
    expect(source).not.toContain('caches')
    expect(source).not.toContain('importScripts')
    expect(source).not.toContain('localStorage')
  })
})

describe('push application server key', () => {
  it('decodes base64url into the subscription key bytes', () => {
    expect([...decodeApplicationServerKey('AQAB')]).toEqual([1, 0, 1])
    expect([...decodeApplicationServerKey('_-8')]).toEqual([255, 239])
  })

  it('refuses a key that is not base64url', () => {
    expect(() => decodeApplicationServerKey('not a key!')).toThrow()
  })
})

describe('browser push port', () => {
  it('reports the Host status with this browser capability and the current endpoint', async () => {
    browser({ subscribed: true })
    const { request, requests } = transport({ [PUSH_OPERATIONS.status]: STATUS })

    const status = await createBrowserPushNotifications(request).status()

    expect(calls[0]).toEqual(['register', PUSH_SERVICE_WORKER_URL])
    expect(requests[0]).toEqual({ operation: 'push.status.get', params: { endpoint } })
    expect(status).toMatchObject({ webPushEnabled: true, applicationServerKey: 'AQAB', browserSupportsPush: true, bark: { keyConfigured: true } })
  })

  it('reports an environment without Push API instead of throwing', async () => {
    vi.stubGlobal('navigator', {})
    const { request, requests } = transport({ [PUSH_OPERATIONS.status]: STATUS })

    const status = await createBrowserPushNotifications(request).status()

    expect(status.browserSupportsPush).toBe(false)
    expect(requests[0]).toEqual({ operation: 'push.status.get', params: { endpoint: null } })
  })

  it('subscribes through PushManager and stores only the public subscription record', async () => {
    browser()
    const { request, requests } = transport({ [PUSH_OPERATIONS.status]: STATUS })

    await createBrowserPushNotifications(request).subscribe()

    const subscribe = calls.find(call => Array.isArray(call) && call[0] === 'subscribe') as [string, PushSubscriptionOptionsInit]
    expect(subscribe[1].userVisibleOnly).toBe(true)
    expect([...(subscribe[1].applicationServerKey as Uint8Array)]).toEqual([1, 0, 1])
    expect(requests.map(entry => entry.operation)).toEqual(['push.status.get', 'push.subscription.upsert', 'push.status.get'])
    expect(requests[1].params).toEqual({
      subscription: { endpoint, expirationTime: null, keys: { p256dh: 'p256dh-value', auth: 'auth-value' } }
    })
  })

  it('refuses to subscribe without permission or without a Host key', async () => {
    browser({ permission: 'denied' })
    const denied = transport({ [PUSH_OPERATIONS.status]: STATUS })
    await expect(createBrowserPushNotifications(denied.request).subscribe())
      .rejects.toThrow('浏览器没有允许通知，请在站点权限中允许后重试。')
    expect(denied.requests.map(entry => entry.operation)).toEqual(['push.status.get'])

    vi.unstubAllGlobals()
    calls.length = 0
    browser()
    const unkeyed = transport({ [PUSH_OPERATIONS.status]: { ...STATUS, webPushEnabled: false, applicationServerKey: null } })
    await expect(createBrowserPushNotifications(unkeyed.request).subscribe())
      .rejects.toThrow('服务端尚未开启推送，暂时只能填写 Bark。')
    expect(calls.some(call => Array.isArray(call) && call[0] === 'subscribe')).toBe(false)
  })

  it('withdraws the Host record before releasing the browser subscription', async () => {
    browser({ subscribed: true })
    const { request, requests } = transport({ [PUSH_OPERATIONS.status]: STATUS })

    await createBrowserPushNotifications(request).unsubscribe()

    expect(requests[0]).toEqual({ operation: 'push.subscription.remove', params: { endpoint } })
    expect(requests.map(entry => entry.operation)).toEqual(['push.subscription.remove', 'push.status.get'])
    expect(calls).toContain('browser.unsubscribe')
  })

  it('keeps the browser subscription when the Host removal fails', async () => {
    browser({ subscribed: true })
    const { request } = transport({ [PUSH_OPERATIONS.remove]: new Error('host offline') })

    await expect(createBrowserPushNotifications(request).unsubscribe()).rejects.toThrow('host offline')
    expect(calls).not.toContain('browser.unsubscribe')
  })

  it('sends the Bark key once inside the save request and never reads it back', async () => {
    browser()
    const { request, requests } = transport({ [PUSH_OPERATIONS.status]: STATUS })
    const port = createBrowserPushNotifications(request)

    await port.saveBark({ server: 'https://bark.example.test', key: 'device-key' })
    expect(requests[0]).toEqual({ operation: 'push.config.save', params: { bark: { server: 'https://bark.example.test', key: 'device-key' } } })

    await port.saveBark({ server: 'https://bark.example.test', key: null })
    expect(requests[2]).toEqual({ operation: 'push.config.save', params: { bark: { server: 'https://bark.example.test' } } })
  })

  it('reports per-channel test results and the bounded ledger', async () => {
    browser()
    const { request, requests } = transport({
      [PUSH_OPERATIONS.test]: { results: [{ channel: 'bark', ok: true }, { channel: 'webpush', ok: false, detail: 'expired' }] },
      [PUSH_OPERATIONS.ledger]: { entries: [{ at: '2026-01-01T00:00:00Z', channel: 'bark', event: 'task_completed', status: 'delivered' }] }
    })
    const port = createBrowserPushNotifications(request)

    expect(await port.sendTest()).toEqual({
      ok: false,
      results: [
        { channel: 'bark', ok: true, skipped: false, detail: null },
        { channel: 'webpush', ok: false, skipped: false, detail: 'expired' }
      ]
    })
    expect(await port.ledger(5)).toEqual([
      { at: '2026-01-01T00:00:00Z', channel: 'bark', event: 'task_completed', status: 'delivered', detail: null }
    ])
    expect(requests.at(-1)).toEqual({ operation: 'push.ledger.list', params: { limit: 5 } })
  })

  it('asks the Host to mint the key pair and sends nothing secret', async () => {
    browser()
    const { request, requests } = transport({
      [PUSH_OPERATIONS.generateVapid]: {
        ...STATUS,
        keyManagementAllowed: true,
        vapidStored: true,
        regenerated: true,
        resubscribeRequired: true
      }
    })
    const port = createBrowserPushNotifications(request)

    expect(await port.generateVapid()).toMatchObject({
      webPushEnabled: true,
      keyManagementAllowed: true,
      vapidStored: true,
      regenerated: true,
      resubscribeRequired: true,
      browserSupportsPush: true
    })
    // An empty body: the Host mints the pair, so nothing secret travels in either
    // direction and the section never holds a key.
    expect(requests[0]).toEqual({ operation: 'push.config.generateVapid', params: {} })
    // One owned request, no follow-up read: the answer already carries the state
    // this gesture produced.
    expect(requests).toHaveLength(1)
  })

  it('refuses the gesture without asking the Host when the answer omits the authority', async () => {
    browser()
    const { request } = transport({ [PUSH_OPERATIONS.generateVapid]: { ...STATUS } })
    const port = createBrowserPushNotifications(request)

    // An older Host answers no authority flag; the section then has nothing to
    // offer, and the port still reports what the Host said rather than inventing it.
    expect(await port.generateVapid()).toMatchObject({
      keyManagementAllowed: false,
      regenerated: false,
      resubscribeRequired: false
    })
  })
})
