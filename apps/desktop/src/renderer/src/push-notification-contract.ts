import { uiAttribute } from './interface-language'

/** Shared Web Push / Bark contract for the settings section.
 *
 * The Renderer never talks to a push service or a Bark server directly and never
 * sees the Bark device key again after it is saved: every call below is an owned
 * request to the Host, and the Host answers with the *state*, never the secret.
 *
 * Wire shapes (operation → params → result), owned by the Host:
 *   push.status.get          { endpoint: string | null } → PushStatusWire
 *   push.subscription.upsert { subscription: BrowserPushSubscriptionRecord } → ignored
 *   push.subscription.remove { endpoint: string } → ignored
 *   push.config.save         { bark: { server: string, key?: string } } → ignored
 *   push.test.send           {} → PushTestWire
 *   push.ledger.list         { limit: number } → { entries: PushDeliveryWire[] }
 *
 * `key` is write-only: omitting it keeps the stored key, and no read path ever
 * returns it. The Renderer keeps it in component state for the save gesture only.
 */
export interface PushStatusWire {
  /** The Host owns VAPID keys, so browser subscriptions can be delivered. */
  webPushEnabled: boolean
  /** base64url VAPID public key, the PushManager `applicationServerKey`. */
  applicationServerKey: string | null
  /** Endpoints the Host stores for this owner. */
  subscriptionCount: number
  /** The Host stores the endpoint this browser reported. */
  thisDeviceSubscribed: boolean
  bark: { server: string | null; keyConfigured: boolean }
}

export interface PushStatusSnapshot extends PushStatusWire {
  /** This browser exposes a service worker container and the Push API. */
  browserSupportsPush: boolean
}

export interface BrowserPushSubscriptionRecord {
  endpoint: string
  expirationTime: number | null
  keys: { p256dh: string; auth: string }
}

export type PushChannel = 'webpush' | 'bark'

export interface PushDeliveryEntry {
  /** Host clock, ISO-8601. */
  at: string
  channel: string
  event: string
  status: string
  detail: string | null
}

export interface PushTestChannelResult {
  /** `null` when the Host reported one unlabelled outcome. */
  channel: PushChannel | null
  ok: boolean
  skipped: boolean
  detail: string | null
}

export interface PushTestOutcome {
  ok: boolean
  results: readonly PushTestChannelResult[]
}

/** The only dependency the shared section needs; absent on surfaces without Web Push. */
export interface PushNotificationPort {
  status(): Promise<PushStatusSnapshot>
  subscribe(): Promise<PushStatusSnapshot>
  /** Stops the Host-side delivery first, then the browser subscription. */
  unsubscribe(): Promise<PushStatusSnapshot>
  saveBark(input: { server: string; key: string | null }): Promise<PushStatusSnapshot>
  sendTest(): Promise<PushTestOutcome>
  ledger(limit: number): Promise<readonly PushDeliveryEntry[]>
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function asText(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function asCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0
}

function contractError(): Error {
  return new Error(uiAttribute('推送状态与当前客户端不兼容，请更新后重试。'))
}

/** Lenient on display-only fields, strict on "the Host answered something else". */
export function pushStatusFromUnknown(value: unknown, browserSupportsPush: boolean): PushStatusSnapshot {
  const wire = asRecord(value)
  if (!wire) throw contractError()
  const bark = asRecord(wire.bark)
  return {
    webPushEnabled: asBoolean(wire.webPushEnabled) ?? false,
    applicationServerKey: asText(wire.applicationServerKey),
    subscriptionCount: asCount(wire.subscriptionCount),
    thisDeviceSubscribed: asBoolean(wire.thisDeviceSubscribed) ?? false,
    bark: { server: asText(bark?.server ?? null), keyConfigured: asBoolean(bark?.keyConfigured) ?? false },
    browserSupportsPush
  }
}

export function pushDeliveryEntriesFromUnknown(value: unknown): readonly PushDeliveryEntry[] {
  const list = Array.isArray(value) ? value : asRecord(value)?.entries
  if (!Array.isArray(list)) return []
  return list.flatMap((raw) => {
    const entry = asRecord(raw)
    if (!entry) return []
    return [{
      at: asText(entry.at) ?? '',
      channel: asText(entry.channel) ?? '',
      event: asText(entry.event) ?? '',
      status: asText(entry.status) ?? '',
      detail: asText(entry.detail)
    }]
  })
}

export function pushTestOutcomeFromUnknown(value: unknown): PushTestOutcome {
  const record = asRecord(value)
  if (!record) return { ok: false, results: [] }
  const list = Array.isArray(record.results) ? record.results : []
  const results = list.flatMap((raw): PushTestChannelResult[] => {
    const item = asRecord(raw)
    if (!item) return []
    const channel = asText(item.channel)
    return [{
      channel: channel === 'webpush' || channel === 'bark' ? channel : null,
      ok: asBoolean(item.ok) ?? false,
      skipped: asBoolean(item.skipped) ?? false,
      detail: asText(item.detail)
    }]
  })
  const ok = asBoolean(record.ok)
  if (results.length > 0) {
    return { ok: ok ?? results.every(result => result.ok || result.skipped), results }
  }
  // Neither per-channel results nor a single verdict: report nothing rather than
  // inventing a failed delivery the Host never claimed.
  if (ok === null) return { ok: false, results: [] }
  return { ok, results: [{ channel: null, ok, skipped: false, detail: asText(record.detail) }] }
}

/** Accepts what a user may paste; refuses embedded credentials and anything but https.
 *
 * A Bark request carries the device key, and the Host applies the same rule, so a
 * plain-HTTP server is refused here instead of failing on every delivery.
 */
export function barkServerFromInput(input: string): { server: string | null; error: string | null } {
  const trimmed = input.trim()
  if (trimmed === '') return { server: null, error: null }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return { server: null, error: uiAttribute('Bark 服务器地址格式不正确，请填写完整地址。') }
  }
  if (url.protocol !== 'https:') {
    return { server: null, error: uiAttribute('Bark 服务器地址必须以 https:// 开头。') }
  }
  if (url.username !== '' || url.password !== '') {
    return { server: null, error: uiAttribute('请勿把 key 写在服务器地址里，key 请填到下方输入框。') }
  }
  return { server: `${url.origin}${url.pathname.replace(/\/+$/u, '')}`, error: null }
}
