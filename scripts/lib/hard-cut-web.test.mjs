// B0 工兵②：旧版 Web 浏览器样本冻结。
//
// 这里只证明三件事：样本完整、散列固定、基线自身的读取器能读懂这些冻结字节。
// 不联网、不启动 Host/Chrome/Electron，也不需要 node_modules：基线读取器直接以
// Node 类型剥离的方式导入，IndexedDB/storage/history 用最小内存宿主重放。
//
// 明确不作断言：新端是否读取、拒绝或迁移这些样本。B0 不反断言新端行为。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import test from 'node:test'
import { browserAuthStorage, TAB_AUTH_KEY } from '../../apps/web/src/auth-storage.ts'
import { browserDeviceStorage, validDeviceId, validDeviceLabel } from '../../apps/web/src/device-storage.ts'
import { browserEditingRecovery } from '../../apps/web/src/editing-recovery.ts'
import { createBrowserNavigationHistory } from '../../apps/web/src/navigation-history.ts'
import { RECOVERY_KEY } from '../../apps/web/src/tab-recovery.ts'
import { parseGeneralPreferences } from '../../apps/desktop/src/shared/general-preferences-model.ts'
import { parseAppearancePatch } from '../../apps/desktop/src/shared/appearance.ts'

const fixtureRoot = resolve(import.meta.dirname, '../fixtures/hard-cut-e13/web')
const profileRoot = join(fixtureRoot, 'profile')
// 冻结锚点：manifest 自身也被钉住。改动任何样本都必须显式修改这两行，避免静默重钉。
const FROZEN_MANIFEST_SHA256 = '5df7fd8baac5aae4755577b52a3e3c498c756c3c7a7085dcf3cbdf9c2675c257'
const FROZEN_MANIFEST_BYTES = 3939
const THREAD = 'thread_01J8Z4N5Q7X9K3M2V6B8C0D1EF'
const LEGACY_THREAD = 'thread_01J7Y3M4P6W8J2L1U5A7B9C0DE'
const CONVERSATION = 'conversation_01J8Z4P6R8Y0M4N3W7C9D1E2FG'
const HEX_64 = /^[a-f0-9]{64}$/
const HEX_32 = /^[a-f0-9]{32}$/
const HEX_24 = /^[a-f0-9]{24}$/
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

async function loadFreeze() {
  const manifestBytes = await readFile(join(fixtureRoot, 'manifest.json'))
  const manifest = JSON.parse(manifestBytes.toString('utf8'))
  const samples = new Map()
  for (const entry of manifest.samples) samples.set(entry.path, JSON.parse(await readFile(join(fixtureRoot, entry.path), 'utf8')))
  return { manifestBytes, manifest, samples }
}

const sampleBytes = path => readFile(join(fixtureRoot, path))

function storageFrom(entries = {}) {
  const map = new Map(Object.entries(entries))
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: key => { map.delete(key) }
  }
}

// 与基线 indexedDB 用法等价的只读宿主：open → transaction → objectStore → get。
// oncomplete 特意排在请求回调之后，行为与真实 IndexedDB 的完成顺序一致。
function installFakeIndexedDb(manifest, samples) {
  const databases = new Map()
  for (const entry of manifest.samples) {
    const sample = samples.get(entry.path)
    if (sample.kind !== 'indexeddb_store') continue
    databases.set(sample.database, new Map([[sample.store,
      new Map(sample.records.map(record => [record.key, structuredClone(record.value)]))]]))
  }
  const previous = globalThis.indexedDB
  globalThis.indexedDB = {
    open(name) {
      const request = {}
      const stores = databases.get(name)
      queueMicrotask(() => {
        if (!stores) { request.error = new Error(`fake database missing: ${name}`); request.onerror?.(); return }
        request.result = {
          transaction(storeName) {
            const store = stores.get(storeName)
            const transaction = {}
            transaction.objectStore = () => ({
              get(key) {
                const get = {}
                queueMicrotask(() => { get.result = store.get(key); get.onsuccess?.() })
                return get
              },
              put(value, key) { store.set(key, value); return {} },
              delete(key) { store.delete(key); return {} }
            })
            setTimeout(() => transaction.oncomplete?.(), 0)
            return transaction
          }
        }
        request.onsuccess?.()
      })
      return request
    }
  }
  return () => {
    if (previous === undefined) delete globalThis.indexedDB
    else globalThis.indexedDB = previous
  }
}

// 基线 createBrowserNavigationHistory 只需要 sessionStorage 与 history.state 的读写面。
function historyHost(sample, state = sample.history_state) {
  const sessionStorage = storageFrom(sample.entries)
  return {
    sessionStorage,
    history: {
      state: structuredClone(state),
      replaceState(next) { this.state = next },
      pushState(next) { this.state = next },
      go() {}
    },
    addEventListener() {},
    removeEventListener() {}
  }
}

test('B0 freeze pins every browser sample by byte length and SHA-256, and lists nothing it does not ship', async () => {
  const { manifestBytes, manifest, samples } = await loadFreeze()
  assert.equal(digest(manifestBytes), FROZEN_MANIFEST_SHA256, 'manifest must be the frozen one')
  assert.equal(manifestBytes.length, FROZEN_MANIFEST_BYTES)
  assert.equal(manifest.schema, 'hard-cut-web-fixture/1')
  assert.equal(manifest.sample_count, manifest.samples.length)

  const listed = new Set()
  for (const entry of manifest.samples) {
    assert.match(entry.path, /^profile\/[a-z0-9-]+\.json$/u, `sample path stays inside profile/: ${entry.path}`)
    assert.equal(listed.has(entry.path), false, `duplicate sample path: ${entry.path}`)
    listed.add(entry.path)
    const bytes = await sampleBytes(entry.path)
    assert.equal(bytes.length, entry.bytes, `byte length drifted: ${entry.path}`)
    assert.equal(digest(bytes), entry.sha256, `sha256 drifted: ${entry.path}`)
    const sample = samples.get(entry.path)
    assert.equal(sample.schema, 'hard-cut-web-sample/1')
    assert.equal(sample.kind, entry.kind)
    assert.equal(sample.captured_origin, manifest.old_origin, `sample must belong to the old origin: ${entry.path}`)
  }

  const shipped = (await readdir(profileRoot)).sort()
  assert.deepEqual(shipped, manifest.samples.map(entry => basename(entry.path)).sort(),
    'profile/ holds exactly the listed samples')
})

test('B0 freeze describes one old origin with two independent editing tabs and their tab leases', async () => {
  const { manifest, samples } = await loadFreeze()
  const sample = name => samples.get(`profile/${name}`)
  const auth = sample('indexeddb-auth-sessions.json')
  const device = sample('indexeddb-device-identity.json')
  const leases = sample('indexeddb-tab-leases.json')
  const tabA = sample('session-storage-tab-a.json')
  const tabB = sample('session-storage-tab-b.json')
  const released = sample('local-storage-tab-released.json')
  const presentation = sample('local-storage-presentation.json')

  // auth/device：IndexedDB 以旧 origin 为键，旧值形状不变。
  const authRecord = auth.records.find(record => record.key === manifest.old_origin)
  assert.ok(authRecord, 'durable session is keyed by the old origin')
  assert.equal(authRecord.value.version, 1)
  assert.equal(authRecord.value.origin, manifest.old_origin)
  assert.match(authRecord.value.token, HEX_64)
  assert.equal(authRecord.value.ownerId, 'local_user')
  assert.equal(authRecord.value.expiresAt, null)
  for (const record of device.records) {
    assert.equal(record.key, manifest.old_origin, 'device identity is keyed by the old origin')
    assert.equal(record.value.origin, manifest.old_origin)
    assert.equal(validDeviceId(record.value.deviceId), true)
    assert.equal(validDeviceLabel(record.value.label), true)
  }

  // 两标签：各自 sessionStorage 的 editor、scope、tabId 与草稿互不相同。
  const sessionOf = tab => JSON.parse(tab.entries[RECOVERY_KEY])
  const sessionA = sessionOf(tabA)
  const sessionB = sessionOf(tabB)
  assert.equal(sessionA.version, 2)
  assert.equal(sessionB.version, 2)
  assert.deepEqual(Object.keys(sessionA).sort(), ['editor', 'origin', 'ownerId', 'pending', 'receivedUploads', 'uploads', 'version'])
  assert.equal(sessionA.origin, manifest.old_origin)
  assert.equal(sessionA.ownerId, 'local_user')
  assert.notEqual(sessionA.editor.clientId, sessionB.editor.clientId)
  assert.notEqual(sessionA.editor.proof, sessionB.editor.proof)
  assert.equal(tabA.scope, `${manifest.presentation_scope}/${sessionA.editor.clientId}`)
  assert.equal(tabB.scope, `${manifest.presentation_scope}/${sessionB.editor.clientId}`)
  for (const tab of [tabA, tabB]) {
    const tabAuth = JSON.parse(tab.entries[TAB_AUTH_KEY])
    assert.equal(tabAuth.origin, manifest.old_origin)
    assert.match(tabAuth.token, HEX_64)
    assert.equal(tabAuth.expiresAt, null)
    assert.match(tab.entries['rovai.web.tab.v1'], HEX_32)
    const edits = JSON.parse(tab.entries['rovai.web.edits.v1'])
    assert.equal(edits.scope, tab.scope)
    assert.ok(Object.keys(edits.entries).length > 0)
  }
  assert.deepEqual(
    Object.keys(JSON.parse(tabA.entries['rovai.web.edits.v1']).entries).filter(key => key === `loom-native-compose:${THREAD}`),
    [`loom-native-compose:${THREAD}`])
  const editsA = JSON.parse(tabA.entries['rovai.web.edits.v1']).entries
  const editsB = JSON.parse(tabB.entries['rovai.web.edits.v1']).entries
  assert.deepEqual(editsA[`single-chat:${THREAD}`], { [`${THREAD}:${CONVERSATION}`]: '单聊草稿 A' })
  assert.equal(typeof editsB[`loom-native-send:${THREAD}`].commandId, 'string')
  assert.notDeepEqual(editsA[`loom-native-compose:${THREAD}`], editsB[`loom-native-compose:${THREAD}`])

  // 标签归属：释放标记等于 A 的租约 documentId，B 的租约不因 A 的标记被顶替。
  const tabIdA = tabA.entries['rovai.web.tab.v1']
  const tabIdB = tabB.entries['rovai.web.tab.v1']
  assert.notEqual(tabIdA, tabIdB)
  assert.deepEqual(leases.records.map(record => record.key).sort(), [tabIdA, tabIdB].sort())
  const leaseA = leases.records.find(record => record.key === tabIdA)
  const leaseB = leases.records.find(record => record.key === tabIdB)
  for (const lease of [leaseA, leaseB]) {
    assert.match(lease.value.documentId, HEX_32)
    assert.equal(Number.isSafeInteger(lease.value.until), true)
    assert.equal(lease.value.until, Date.parse(manifest.recorded_at_lease_until))
  }
  assert.equal(Date.parse(manifest.recorded_at_lease_until) - Date.parse(manifest.recorded_at), 30_000,
    'frozen lease keeps the baseline 30s lifetime')
  assert.deepEqual(released.entries, { [`rovai.web.released:${tabIdA}`]: leaseA.value.documentId },
    'the release marker names the same document as tab A lease (same-tab reload may reclaim)')
  assert.equal(Object.values(released.entries).includes(leaseB.value.documentId), false,
    'no release marker hands tab B lease to another document')

  // 历史快照必须带 history.state 伴生标记，ids 与 entries 一一对应。
  for (const tab of [tabA, tabB]) {
    const history = JSON.parse(tab.entries[`rovai.web.history.v1:${tab.scope}`])
    assert.equal(history.ids.length, history.snapshot.entries.length)
    for (const id of history.ids) assert.match(id, HEX_24)
    assert.ok(Number.isInteger(history.snapshot.index))
    assert.ok(history.snapshot.index >= 0 && history.snapshot.index < history.snapshot.entries.length)
    assert.equal(tab.history_state.rovai.scope, tab.scope)
    assert.ok(history.ids.includes(tab.history_state.rovai.id))
  }

  // 界面偏好只挂在旧 presentation scope 下。
  for (const key of Object.keys(presentation.entries)) {
    assert.ok(key.startsWith(`rovai.presentation:${manifest.presentation_scope}:`), `unexpected presentation key: ${key}`)
  }
})

test('baseline Web readers accept the frozen old-origin profile', async () => {
  const { manifest, samples } = await loadFreeze()
  const sample = name => samples.get(`profile/${name}`)
  const auth = sample('indexeddb-auth-sessions.json')
  const device = sample('indexeddb-device-identity.json')
  const tabA = sample('session-storage-tab-a.json')
  const tabB = sample('session-storage-tab-b.json')
  const presentation = sample('local-storage-presentation.json')

  const restoreIndexedDb = installFakeIndexedDb(manifest, samples)
  try {
    // 真实的 auth-storage.ts / device-storage.ts 读取器，不是测试内的再实现。
    assert.deepEqual(await browserAuthStorage(manifest.old_origin).read(), auth.records[0].value)
    assert.equal(await browserAuthStorage('http://127.0.0.1:1').read(), null,
      'the durable session is origin-keyed, so another origin reads nothing')
    assert.deepEqual(await browserDeviceStorage(manifest.old_origin).read(),
      { version: 1, origin: manifest.old_origin, deviceId: device.records[0].value.deviceId, label: 'Mac 浏览器' })
  } finally {
    restoreIndexedDb()
  }

  // 真实 editing-recovery.ts：两标签各自读回自己的草稿，且互相隔离。
  const recoveryA = browserEditingRecovery(tabA.scope, storageFrom(tabA.entries))
  const recoveryB = browserEditingRecovery(tabB.scope, storageFrom(tabB.entries))
  assert.equal(recoveryA.get(`loom-native-compose:${THREAD}`), '标签 A 未发送的草稿')
  assert.deepEqual(recoveryA.get(`single-chat:${THREAD}`), { [`${THREAD}:${CONVERSATION}`]: '单聊草稿 A' })
  assert.equal(recoveryB.get(`loom-native-compose:${THREAD}`), '标签 B 独立草稿')
  assert.equal(typeof recoveryB.get(`loom-native-send:${THREAD}`).commandId, 'string')
  assert.equal(browserEditingRecovery(tabB.scope, storageFrom(tabA.entries)).get(`loom-native-compose:${THREAD}`), null,
    'tab B reader cannot resolve tab A storage because the frozen scope differs')

  // 真实 navigation-history.ts：伴生 history.state 匹配时恢复快照，并回写规范化结果。
  const hostA = historyHost(tabA)
  const historyA = createBrowserNavigationHistory(tabA.scope, hostA)
  const frozenA = JSON.parse(tabA.entries[`rovai.web.history.v1:${tabA.scope}`])
  assert.deepEqual(historyA.initial, { entries: frozenA.snapshot.entries, index: frozenA.snapshot.index })
  assert.deepEqual(JSON.parse(hostA.sessionStorage.getItem(`rovai.web.history.v1:${tabA.scope}`)).ids, frozenA.ids)

  const hostNoMarker = historyHost(tabA, null)
  assert.equal(createBrowserNavigationHistory(tabA.scope, hostNoMarker).initial, null,
    'a sessionStorage snapshot without its history.state marker is not recoverable')

  const hostB = historyHost(tabB)
  const historyB = createBrowserNavigationHistory(tabB.scope, hostB)
  assert.deepEqual(historyB.initial, {
    entries: [{ kind: 'camp', threadId: LEGACY_THREAD }, { kind: 'quick_chat' }], index: 0
  }, 'the baseline reader normalizes the frozen legacy campId target')
  assert.deepEqual(JSON.parse(hostB.sessionStorage.getItem(`rovai.web.history.v1:${tabB.scope}`)).snapshot.entries[0],
    { kind: 'camp', threadId: LEGACY_THREAD })

  // 真实 presentation 解析器读取 localStorage 偏好。
  const generalKey = `rovai.presentation:${manifest.presentation_scope}:general`
  const storedGeneral = parseGeneralPreferences(JSON.parse(presentation.entries[generalKey]))
  assert.ok(storedGeneral, 'frozen general preferences stay parseable')
  assert.deepEqual(storedGeneral, JSON.parse(presentation.entries[generalKey]))
  assert.equal(storedGeneral.schemaVersion, 7)
  assert.equal(storedGeneral.interfaceLanguagePreference, 'zh-CN')
  const storedAppearance = parseAppearancePatch(JSON.parse(presentation.entries[`rovai.presentation:${manifest.presentation_scope}:appearance`]))
  assert.deepEqual(storedAppearance, { preference: 'night', readingDensity: 'standard', motionPreference: 'system' })
})

test('B0 freeze declares its own limits and does not assert new-end behavior', async () => {
  const { manifest, samples } = await loadFreeze()
  assert.equal(manifest.fixture_scope, 'minimal_old_origin_storage_records')
  assert.equal(manifest.not_a_full_profile, true)
  assert.match(manifest.generated_by, /^hand_authored_/u)
  assert.ok(manifest.generation_notes.some(note => /No live browser profile/u.test(note)))
  assert.equal(manifest.claims.old_browser_readers_accept_samples, true)
  assert.equal(manifest.claims.samples_complete_for_listed_stores, true)
  assert.equal(manifest.claims.real_full_chrome_profile, false)
  assert.equal(manifest.claims.captured_from_live_browser, false)
  assert.equal(manifest.claims.contains_real_credentials, false)
  assert.equal(manifest.claims.contains_indexeddb_leveldb_bytes, false)
  assert.equal(manifest.claims.new_end_behavior_asserted, false, 'B0 never asserts new-end acceptance or rejection')
  assert.ok(manifest.limits.length >= 4)

  // 样本只描述旧 origin；一旦混入第二个 origin，就不能再声称“旧 origin 样本冻结”。
  for (const entry of manifest.samples) {
    const text = (await sampleBytes(entry.path)).toString('utf8')
    for (const origin of text.match(/https?:\/\/[^"\\\s]+/gu) ?? []) {
      assert.ok(origin === manifest.old_origin || origin.startsWith(`${manifest.old_origin}/`),
        `sample mentions an origin outside the freeze: ${entry.path} → ${origin}`)
    }
    assert.equal(samples.get(entry.path).captured_origin, manifest.old_origin)
  }
})
