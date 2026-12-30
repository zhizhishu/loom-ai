import { afterEach, expect, it, vi } from 'vitest'
import { browserAuthStorage } from './auth-storage'
import { acquireTabRecovery } from './tab-recovery'

function database() {
  const read: { onsuccess?: () => void } = {}
  const store = { get: vi.fn(() => read), put: vi.fn(), delete: vi.fn() }
  const transaction = { objectStore: () => store, abort: vi.fn(), oncomplete: undefined as (() => void) | undefined }
  const db = { transaction: vi.fn(() => transaction), close: vi.fn() }
  const open = { result: db, onsuccess: undefined as (() => void) | undefined }
  return { open, db, transaction, store, read }
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('evicts a timed-out open and closes its late result without replacing the retry', async () => {
  vi.useFakeTimers()
  const old = database(), next = database()
  vi.stubGlobal('indexedDB', { open: vi.fn().mockReturnValueOnce(old.open).mockReturnValue(next.open) })
  const auth = browserAuthStorage('https://loom.test')
  const failed = expect(auth.read()).rejects.toMatchObject({ name: 'TimeoutError' })
  await vi.advanceTimersByTimeAsync(5_000)
  await failed
  const retry = auth.read()
  next.open.onsuccess!()
  old.open.onsuccess!()
  await vi.advanceTimersByTimeAsync(0)
  expect(old.db.close).toHaveBeenCalledOnce()
  expect(old.db.transaction).not.toHaveBeenCalled()
  next.read.onsuccess!()
  next.transaction.oncomplete!()
  await expect(retry).resolves.toBeNull()
})

it('blocks editing on foreground until an expired lease is reconfirmed, ignoring a late success', async () => {
  vi.useFakeTimers()
  const first = database(), stalled = database()
  first.db.transaction.mockReturnValueOnce(first.transaction).mockReturnValue(stalled.transaction)
  vi.stubGlobal('indexedDB', { open: () => first.open })
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
  const status = vi.fn()
  const acquired = acquireTabRecovery({ getItem: () => 'tab', setItem: vi.fn(), removeItem: vi.fn() }, status)
  first.open.onsuccess!()
  await vi.advanceTimersByTimeAsync(0)
  first.read.onsuccess!(); first.transaction.oncomplete!()
  const owner = await acquired
  try {
    vi.setSystemTime(Date.now() + 31_000) // background suspension without a heartbeat
    document.dispatchEvent(new Event('visibilitychange'))
    expect(status).toHaveBeenLastCalledWith('checking')
    await expect(owner.assert()).rejects.toThrow('编辑归属')
    await vi.advanceTimersByTimeAsync(5_000)
    stalled.read.onsuccess!(); stalled.transaction.oncomplete!()
    await vi.advanceTimersByTimeAsync(0)
    expect(status).toHaveBeenLastCalledWith('blocked')
    expect(stalled.store.put).not.toHaveBeenCalled()
    await expect(owner.assert()).rejects.toThrow('编辑归属')
  } finally { owner.close() }
})

it.each(['read', 'commit'])('does not fork or touch drafts when lease %s times out and completes late', async phase => {
  vi.useFakeTimers()
  const { open, db, transaction, store, read } = database()
  vi.stubGlobal('indexedDB', { open: () => open })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
  const storage = { getItem: () => 'existing-tab', setItem: vi.fn(), removeItem: vi.fn() }
  const failed = expect(acquireTabRecovery(storage)).rejects.toMatchObject({ name: 'TimeoutError' })
  open.onsuccess!()
  await vi.advanceTimersByTimeAsync(0)
  if (phase === 'commit') read.onsuccess!()
  await vi.advanceTimersByTimeAsync(5_000)
  await failed
  expect(transaction.abort).toHaveBeenCalledOnce()
  if (phase === 'read') read.onsuccess!()
  transaction.oncomplete!()
  await vi.advanceTimersByTimeAsync(200)
  expect(db.transaction).toHaveBeenCalledOnce()
  expect(store.put).toHaveBeenCalledTimes(phase === 'commit' ? 1 : 0)
  expect(store.delete).not.toHaveBeenCalled()
  expect(storage.setItem).not.toHaveBeenCalled()
  expect(storage.removeItem).not.toHaveBeenCalled()
})
