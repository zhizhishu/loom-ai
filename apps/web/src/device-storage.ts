/** One browser's durable device identity. The Host remains the authority for
 * whether this id is still registered; this document only lets the same browser
 * present its earlier pairing on the next login. No Bearer, editor proof, draft
 * or project data is stored here. */
export interface BrowserDevice {
  version: 1
  origin: string
  deviceId: string
  label: string
}

export interface DeviceStorage {
  read(): Promise<BrowserDevice | null>
  write(device: BrowserDevice): Promise<void>
  /** Clear only when the stored row is still the id being revoked/rotated. */
  clear(deviceId?: string): Promise<void>
}

/** Mirrors the Host's 64 lowercase hex device id validation. */
export function validDeviceId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

export function validDeviceLabel(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= 60
}

/** A stable, bounded label from the browser's own platform hints. It is only a
 * display aid: the Host never treats it as an identity or a physical-device
 * fingerprint. */
export function browserDeviceLabel(): string {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent
  const label = /iPhone/i.test(agent) ? 'iPhone 浏览器'
    : /iPad/i.test(agent) ? 'iPad 浏览器'
      : /Android/i.test(agent) ? 'Android 浏览器'
        : /Macintosh|Mac OS X/i.test(agent) ? 'Mac 浏览器'
          : /Windows/i.test(agent) ? 'Windows 浏览器'
            : /Linux/i.test(agent) ? 'Linux 浏览器'
              : 'Web 浏览器'
  return label.slice(0, 60)
}

const DATABASE = 'rovai-web-device-v1'
const STORE = 'devices'

let database: Promise<IDBDatabase> | undefined
const openBrowserDatabase = () => database ??= new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open(DATABASE, 1)
  request.onupgradeneeded = () => request.result.createObjectStore(STORE)
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => { database = undefined; reject(new Error('无法打开浏览器设备存储。')) }
})

function readBrowserDevice(value: unknown, origin: string): BrowserDevice | null {
  if (!value || typeof value !== 'object') return null
  const stored = value as Partial<BrowserDevice>
  if (stored.version !== 1 || stored.origin !== origin || !validDeviceId(stored.deviceId)) return null
  const label = validDeviceLabel(stored.label) ? stored.label!.trim() : browserDeviceLabel()
  return { version: 1, origin, deviceId: stored.deviceId, label }
}

/** IndexedDB-backed device identity, following `auth-storage.ts`. Kept separate
 * so clearing a rejected device never touches the ordinary login credential. */
export function browserDeviceStorage(origin: string): DeviceStorage {
  const access = async (update?: (value: BrowserDevice | null, store: IDBObjectStore) => void): Promise<BrowserDevice | null> => {
    const db = await openBrowserDatabase()
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, update ? 'readwrite' : 'readonly')
      const store = transaction.objectStore(STORE)
      const request = store.get(origin)
      let value: BrowserDevice | null = null
      request.onsuccess = () => { value = readBrowserDevice(request.result, origin); update?.(value, store) }
      transaction.oncomplete = () => resolve(value)
      transaction.onerror = transaction.onabort = () => reject(new Error('浏览器设备状态未能保存，请检查浏览器存储后重试。'))
    })
  }
  return {
    read: () => access(),
    async write(value) {
      if (value.origin !== origin || value.version !== 1 || !validDeviceId(value.deviceId) || !validDeviceLabel(value.label)) {
        throw new Error('设备身份无效。')
      }
      const normalized = { version: 1 as const, origin, deviceId: value.deviceId, label: value.label.trim() }
      await access((_previous, store) => store.put(normalized, origin))
    },
    async clear(deviceId) {
      await access((previous, store) => {
        if (deviceId === undefined || previous?.deviceId === deviceId) store.delete(origin)
      })
    }
  }
}
