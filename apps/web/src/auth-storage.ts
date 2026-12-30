import { accessStore, openDatabase } from './browser-storage.ts'

/** One ordinary Bearer Session lets this browser reopen. Editor proofs, drafts,
 * commands and tab ownership are deliberately absent from durable auth storage. */
export interface BrowserSession {
  version: 1
  origin: string
  token: string
  ownerId: string
  expiresAt: number | null
  /** Host-declared cloud identity (web boundary simulated tenancy); absent on single-user Hosts. */
  cloudUser?: import('../../desktop/src/renderer/src/business-environment').CloudUser | null
}
export interface AuthStorage {
  read(): Promise<BrowserSession | null>
  write(session: BrowserSession, expectedToken?: string, current?: () => boolean): Promise<void>
  remove(token: string): Promise<void>
}
export const TAB_AUTH_KEY = 'loom.web.auth.v1'

let database: Promise<IDBDatabase> | undefined
const openBrowserDatabase = () => database ??= openDatabase('loom-web-auth-v1', 'sessions', '无法打开浏览器登录存储。')
  .catch(error => { database = undefined; throw error })

/** Serialize only active preference writes across tabs. The navigation JSON stays
 * in localStorage; this existing IDB store holds no copy, queue or project data. */
export async function withBrowserPreferenceWrite<T>(scope: string, update: () => T): Promise<T> {
  const db = await openBrowserDatabase()
  return accessStore(db, 'sessions', 'readwrite', `presentation:${scope}`, '界面偏好暂时无法保存。', () => update())
}

export function browserAuthStorage(origin: string): AuthStorage {
  const access = async (update?: (value: BrowserSession | null, store: IDBObjectStore) => void): Promise<BrowserSession | null> => {
    const db = await openBrowserDatabase()
    return accessStore(db, 'sessions', update ? 'readwrite' : 'readonly', origin, '登录状态未能保存，请检查浏览器存储后重试。', (row, store) => {
      const value = (row ?? null) as BrowserSession | null
      update?.(value, store)
      return value
    })
  }
  return {
    read: () => access(),
    async write(value, expectedToken, current = () => true) {
      await access((previous, store) => {
        if (current() && (expectedToken === undefined || previous === null || previous.token === expectedToken)) store.put(value, origin)
      })
    },
    async remove(token) { await access((previous, store) => { if (previous?.token === token) store.delete(origin) }) }
  }
}
