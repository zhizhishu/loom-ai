import { accessStore, openDatabase } from './browser-storage.ts'

/** Non-secret document leases serialize tab ownership, including copied
 * sessionStorage. IndexedDB transactions work on HTTP LAN origins as well as
 * HTTPS. This lease contains no credentials or editing content; it owns only
 * the tab's editor and drafts, independently from browser authentication. */
const DATABASE = 'loom-web-tab-owners-v1'
const LIFETIME = 30_000
export const RECOVERY_KEY = 'loom.web.session.v1'
export interface RecoveryStorage { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }

export type TabStatus = 'checking' | 'owned' | 'blocked'

export async function acquireTabRecovery(storage: RecoveryStorage = sessionStorage, onStatus?: (status: TabStatus) => void) {
  const documentId = randomId()
  const oldTabId = storage.getItem('loom.web.tab.v1')
  let tabId = oldTabId ?? randomId()
  const database = await openDatabase(DATABASE, 'leases', '无法准备当前标签页的编辑恢复存储。')
  let claimed = false
  const lease = (release = false) => accessStore(database, 'leases', 'readwrite', tabId, '无法核对当前标签页的编辑归属。', (row, store) => {
    const current = row as { documentId: string; until: number } | undefined
    if (release) { if (current?.documentId === documentId) store.delete(tabId); return 0 }
    const released = localStorage.getItem(`loom.web.released:${tabId}`)
    if (current && (!current.documentId || !Number.isFinite(current.until))) throw new Error('无法核对当前标签页的编辑归属。')
    if (current && current.documentId !== documentId && current.documentId !== released && current.until > Date.now()) return 0
    // On BFCache return the old release marker must not authorize another copy.
    if (released === documentId) localStorage.removeItem(`loom.web.released:${tabId}`)
    const until = Date.now() + LIFETIME
    store.put({ documentId, until }, tabId)
    claimed = true
    return until
  })
  let fork: boolean, expiresAt: number
  try {
    expiresAt = await lease()
    // Only two committed conflicts prove a copy. A timeout is never a reason to fork.
    if (expiresAt === 0) { await new Promise(resolve => setTimeout(resolve, 150)); expiresAt = await lease() }
    fork = expiresAt === 0
    if (fork) { tabId = randomId(); expiresAt = await lease() }
    if (expiresAt <= Date.now()) throw new Error('无法确认当前标签页的编辑归属。')
    storage.setItem('loom.web.tab.v1', tabId)
  } catch (error) {
    database.close()
    // A commit already in progress may be too late to abort. Release only our own id.
    if (claimed) localStorage.setItem(`loom.web.released:${tabId}`, documentId)
    throw error
  }
  let active = true
  let epoch = 0
  const assert = async () => {
    const checking = epoch
    try {
      const next = active ? await lease() : 0
      if (!active || checking !== epoch || next <= Date.now()) throw new Error('此页面的编辑归属已改变，请刷新后恢复。')
      expiresAt = next
    } catch (error) {
      if (checking === epoch && active) { active = false; onStatus?.('blocked') }
      throw error
    }
  }
  const hide = () => {
    epoch++
    active = false
    onStatus?.('checking')
    // Async IDB writes may be abandoned when a document unloads. This synchronous,
    // non-secret release marker lets the next document claim that exact lease.
    localStorage.setItem(`loom.web.released:${tabId}`, documentId)
    void lease(true).catch(() => undefined)
  }
  const show = () => {
    if (active && expiresAt > Date.now()) return
    active = false
    const checking = ++epoch
    onStatus?.('checking')
    void lease().catch(() => 0).then(next => {
      if (checking !== epoch) return
      expiresAt = next
      active = next > Date.now()
      onStatus?.(active ? 'owned' : 'blocked')
    })
  }
  // iOS can suspend timers without pagehide. Recheck an expired lease before editing.
  const visible = () => { if (active && document.visibilityState === 'visible') show() }
  const heartbeat = setInterval(() => {
    if (!active) return
    if (expiresAt <= Date.now()) show()
    else void assert().catch(() => undefined)
  }, 5000)
  document.addEventListener('visibilitychange', visible)
  window.addEventListener('pagehide', hide)
  window.addEventListener('pageshow', show)
  return {
    fork, assert,
    close() {
      clearInterval(heartbeat)
      document.removeEventListener('visibilitychange', visible)
      window.removeEventListener('pagehide', hide); window.removeEventListener('pageshow', show); hide()
    }
  }
}

function randomId(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('')
}
