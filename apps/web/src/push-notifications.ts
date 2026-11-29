import { uiAttribute } from '../../desktop/src/renderer/src/interface-language'
import {
  pushDeliveryEntriesFromUnknown,
  pushGenerateOutcomeFromUnknown,
  pushStatusFromUnknown,
  pushTestOutcomeFromUnknown,
  type BrowserPushSubscriptionRecord,
  type PushGenerateVapidOutcome,
  type PushNotificationPort,
  type PushStatusSnapshot,
  type PushTestOutcome
} from '../../desktop/src/renderer/src/push-notification-contract'
import type { WebOperation } from './client'

/** Operation names the Host owns; the section never spells them out itself. */
export const PUSH_OPERATIONS = {
  status: 'push.status.get',
  upsert: 'push.subscription.upsert',
  remove: 'push.subscription.remove',
  test: 'push.test.send',
  ledger: 'push.ledger.list',
  config: 'push.config.save',
  // The owner's one gesture for the Host's own VAPID triple. A member Session is
  // refused at the network boundary before this reaches Core.
  generateVapid: 'push.config.generateVapid'
} as const

/** Served from `apps/web/public`, registered lazily on the first push gesture. */
export const PUSH_SERVICE_WORKER_URL = '/push-sw.js'

type PushRequest = <T>(operation: WebOperation, params?: unknown) => Promise<T>

function supportsBrowserPush(): boolean {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof PushManager !== 'undefined'
}

/** base64url VAPID key → `PushManager.subscribe({ applicationServerKey })` bytes. */
export function decodeApplicationServerKey(key: string): Uint8Array<ArrayBuffer> {
  const normalized = key.trim().replace(/-/gu, '+').replace(/_/gu, '/')
  const padded = normalized.padEnd(normalized.length + (4 - normalized.length % 4) % 4, '=')
  let binary: string
  try {
    binary = atob(padded)
  } catch {
    throw new Error(uiAttribute('服务端推送公钥无效，请联系管理员检查推送配置。'))
  }
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

async function serviceWorkerRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!supportsBrowserPush()) return null
  try {
    // Same origin and default scope: `/push-sw.js` may control the application root.
    return await navigator.serviceWorker.register(PUSH_SERVICE_WORKER_URL)
  } catch {
    // A missing or rejected worker is a status, not a crash: the section reports it.
    return null
  }
}

async function existingSubscription(registration: ServiceWorkerRegistration): Promise<PushSubscription | null> {
  try {
    return await registration.pushManager.getSubscription()
  } catch {
    return null
  }
}

function subscriptionRecord(subscription: PushSubscription): BrowserPushSubscriptionRecord {
  const json = subscription.toJSON()
  const p256dh = json.keys?.p256dh
  const auth = json.keys?.auth
  if (!json.endpoint || !p256dh || !auth) {
    throw new Error(uiAttribute('浏览器未能生成完整的推送订阅，请重试。'))
  }
  return { endpoint: json.endpoint, expirationTime: json.expirationTime ?? null, keys: { p256dh, auth } }
}

/**
 * Browser Push mechanics plus the three Host reads/writes the section needs.
 * The Bark key is forwarded once, inside the save request, and is never stored,
 * logged or re-read here — the Host reports `keyConfigured` instead.
 */
export function createBrowserPushNotifications(request: PushRequest): PushNotificationPort {
  const readStatus = async (): Promise<PushStatusSnapshot> => {
    const registration = await serviceWorkerRegistration()
    const subscription = registration ? await existingSubscription(registration) : null
    const wire = await request<unknown>(PUSH_OPERATIONS.status, { endpoint: subscription?.endpoint ?? null })
    return pushStatusFromUnknown(wire, registration !== null)
  }

  return {
    status: readStatus,
    async subscribe(): Promise<PushStatusSnapshot> {
      const registration = await serviceWorkerRegistration()
      if (!registration) throw new Error(uiAttribute('当前浏览器无法启用推送，请用 HTTPS 打开并允许通知后重试。'))
      const current = await readStatus()
      if (!current.webPushEnabled || !current.applicationServerKey) {
        throw new Error(uiAttribute('服务端尚未开启推送，暂时只能填写 Bark。'))
      }
      // Ask before subscribing: the prompt needs this click, and a denied site
      // keeps a rejected subscription forever otherwise.
      const permission = Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission()
      if (permission !== 'granted') throw new Error(uiAttribute('浏览器没有允许通知，请在站点权限中允许后重试。'))
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: decodeApplicationServerKey(current.applicationServerKey)
      })
      await request<unknown>(PUSH_OPERATIONS.upsert, { subscription: subscriptionRecord(subscription) })
      return readStatus()
    },
    async unsubscribe(): Promise<PushStatusSnapshot> {
      const registration = await serviceWorkerRegistration()
      const subscription = registration ? await existingSubscription(registration) : null
      if (subscription) {
        // Host first: a failure leaves both sides untouched and the retry honest.
        await request<unknown>(PUSH_OPERATIONS.remove, { endpoint: subscription.endpoint })
        await subscription.unsubscribe()
      }
      return readStatus()
    },
    async saveBark({ server, key }): Promise<PushStatusSnapshot> {
      await request<unknown>(PUSH_OPERATIONS.config, { bark: key === null ? { server } : { server, key } })
      return readStatus()
    },
    async generateVapid(): Promise<PushGenerateVapidOutcome> {
      // Nothing secret travels either way: the Host mints the pair, seals the
      // private half and answers only the public key plus the two gesture facts.
      const wire = await request<unknown>(PUSH_OPERATIONS.generateVapid, {})
      const registration = await serviceWorkerRegistration()
      return pushGenerateOutcomeFromUnknown(wire, registration !== null)
    },
    async revokeVapid(): Promise<PushStatusSnapshot> {
      // Nothing secret travels here: the section asks the Host to forget the
      // triple it stored and can neither read nor replace it.
      await request<unknown>(PUSH_OPERATIONS.config, { vapid: { clear: true } })
      return readStatus()
    },
    async sendTest(): Promise<PushTestOutcome> {
      return pushTestOutcomeFromUnknown(await request<unknown>(PUSH_OPERATIONS.test, {}))
    },
    async ledger(limit: number) {
      return pushDeliveryEntriesFromUnknown(await request<unknown>(PUSH_OPERATIONS.ledger, { limit }))
    }
  }
}
