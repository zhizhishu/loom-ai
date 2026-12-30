// Safari can leave both open requests and queued transactions pending indefinitely.
const STORAGE_TIMEOUT = 5_000

export function openDatabase(name: string, store: string, message: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      reject(new DOMException('打开浏览器存储超时，请重新加载。', 'TimeoutError'))
    }, STORAGE_TIMEOUT)
    request.onupgradeneeded = () => {
      if (expired) request.transaction?.abort()
      else request.result.createObjectStore(store)
    }
    request.onerror = () => { clearTimeout(timer); reject(new Error(message)) }
    request.onsuccess = () => {
      clearTimeout(timer)
      // IDBOpenDBRequest has no abort(). Never publish a late connection to the cache.
      if (expired) request.result.close()
      else resolve(request.result)
    }
  })
}

/** Only a committed transaction confirms a lease or write. Never run a late update callback. */
export function accessStore<T>(db: IDBDatabase, name: string, mode: IDBTransactionMode, key: string,
  message: string, update: (previous: unknown, store: IDBObjectStore) => T): Promise<T> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(name, mode)
    const store = transaction.objectStore(name)
    const request = store.get(key)
    let result: { value: T } | undefined
    let finished = false
    const fail = (error: unknown): void => {
      finished = true
      clearTimeout(timer)
      reject(error)
      try { transaction.abort() } catch { /* already committing or aborted */ }
    }
    const timer = setTimeout(() => fail(new DOMException('浏览器存储响应超时，请重试。', 'TimeoutError')), STORAGE_TIMEOUT)
    request.onsuccess = () => {
      if (finished) return
      try { result = { value: update(request.result, store) } } catch (error) { fail(error) }
    }
    transaction.oncomplete = () => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      if (result) resolve(result.value)
      else reject(new Error(message))
    }
    transaction.onerror = transaction.onabort = () => { if (!finished) fail(new Error(message)) }
  })
}
