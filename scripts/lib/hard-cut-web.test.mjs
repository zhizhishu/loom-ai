// B0 Web 浏览器样本冻结 + 当前硬切负向验收。
//
// 冻结部分只证明：样本完整、散列固定、旧 origin 记录结构可读；样本 bytes/hash
// 与 manifest 钉死，不改写、不迁移。当前硬切部分证明：LOOM 读取器不采用旧
// IndexedDB/storage/history 命名空间，也不把旧字段当作当前记录。
// 不联网、不启动 Host/Chrome/Electron，也不需要 node_modules。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import test from 'node:test'
import { browserAuthStorage } from '../../apps/web/src/auth-storage.ts'
import { browserDeviceStorage, validDeviceId, validDeviceLabel } from '../../apps/web/src/device-storage.ts'
import { browserEditingRecovery } from '../../apps/web/src/editing-recovery.ts'
import { createBrowserNavigationHistory } from '../../apps/web/src/navigation-history.ts'
import { parseGeneralPreferences } from '../../apps/desktop/src/shared/general-preferences-model.ts'
import { parseAppearancePatch } from '../../apps/desktop/src/shared/appearance.ts'

const repository = resolve(import.meta.dirname, '../..')
const fixtureRoot = join(repository, 'scripts/fixtures/hard-cut-e13/web')
const profileRoot = join(fixtureRoot, 'profile')
// 冻结锚点：manifest 自身也被钉住。改动任何样本都必须显式修改这两行，避免静默重钉。
const FROZEN_MANIFEST_SHA256 = '5df7fd8baac5aae4755577b52a3e3c498c756c3c7a7085dcf3cbdf9c2675c257'
const FROZEN_MANIFEST_BYTES = 3939
const THREAD = 'thread_01J8Z4N5Q7X9K3M2V6B8C0D1EF'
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
  const opened = []
  for (const entry of manifest.samples) {
    const sample = samples.get(entry.path)
    if (sample.kind !== 'indexeddb_store') continue
    databases.set(sample.database, new Map([[sample.store,
      new Map(sample.records.map(record => [record.key, structuredClone(record.value)]))]]))
  }
  const previous = globalThis.indexedDB
  globalThis.indexedDB = {
    open(name) {
      opened.push(name)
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
  return {
    opened,
    restore () {
      if (previous === undefined) delete globalThis.indexedDB
      else globalThis.indexedDB = previous
    }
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
  const sessionOf = tab => JSON.parse(tab.entries['rovai.web.session.v1'])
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
    const tabAuth = JSON.parse(tab.entries['rovai.web.auth.v1'])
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

test('current LOOM readers reject the frozen old-origin records without importing them', async () => {
  const { manifest, samples } = await loadFreeze()
  const sample = name => samples.get(`profile/${name}`)
  const tabA = sample('session-storage-tab-a.json')
  const tabB = sample('session-storage-tab-b.json')
  const presentation = sample('local-storage-presentation.json')

  const idb = installFakeIndexedDb(manifest, samples)
  try {
    // The current readers may fail closed on an absent LOOM database or return
    // null; neither may return the frozen old record. The fake records every
    // database name opened, so an old namespace is a hard failure.
    await assertNoOldRead(browserAuthStorage(manifest.old_origin).read(), 'durable auth')
    await assertNoOldRead(browserDeviceStorage(manifest.old_origin).read(), 'durable device')
    assert.ok(idb.opened.length >= 2, 'the current readers must probe their own stores')
    assert.equal(idb.opened.some(name => /rovai/u.test(name)), false,
      `current readers opened an old database namespace: ${idb.opened.join(', ')}`)
  } finally {
    idb.restore()
  }

  // The current editing reader uses the LOOM namespace; the frozen old keys must
  // not be accepted by the current reader.
  for (const tab of [tabA, tabB]) {
    const recovery = browserEditingRecovery(tab.scope, storageFrom(tab.entries))
    assert.equal(recovery.get(`loom-native-compose:${THREAD}`), null,
      'old editing recovery records must not be imported')
    assert.equal(recovery.get(`single-chat:${THREAD}`), null,
      'old single-chat drafts must not be imported')
    assert.equal(recovery.get(`loom-native-send:${THREAD}`), null,
      'old send receipts must not be imported')
  }

  // The current history reader uses the LOOM key and history.state.loom marker;
  // the frozen old key/state must leave a blank initial state, not a restored one.
  for (const tab of [tabA, tabB]) {
    assert.equal(createBrowserNavigationHistory(tab.scope, historyHost(tab)).initial, null,
      'old navigation snapshots must not be restored')
  }

  // The current preference reader uses the LOOM presentation namespace. Check the
  // actual reader source rather than importing its extensionless TS graph in a
  // dependency-free Node test; the old key stays valid only as frozen history.
  const generalPreferencesSource = await readFile(join(repository, 'apps/web/src/general-preferences.ts'), 'utf8')
  assert.match(generalPreferencesSource, /loom\.presentation:/u, 'current preference reader must use the LOOM namespace')
  assert.doesNotMatch(generalPreferencesSource, /rovai\.presentation:/u, 'old preference namespace must not remain the live key')

  // The frozen presentation value itself remains structurally readable as
  // historical data; this is not an assertion that the current reader imports it.
  const generalKey = `rovai.presentation:${manifest.presentation_scope}:general`
  const storedGeneral = parseGeneralPreferences(JSON.parse(presentation.entries[generalKey]))
  assert.ok(storedGeneral, 'frozen general preferences stay parseable as history')
  assert.deepEqual(storedGeneral, JSON.parse(presentation.entries[generalKey]))
  assert.equal(storedGeneral.schemaVersion, 7)
  assert.equal(storedGeneral.interfaceLanguagePreference, 'zh-CN')
  const storedAppearance = parseAppearancePatch(JSON.parse(presentation.entries[`rovai.presentation:${manifest.presentation_scope}:appearance`]))
  assert.deepEqual(storedAppearance, { preference: 'night', readingDensity: 'standard', motionPreference: 'system' })

  // The frozen records remain readable as historical data and keep their fields;
  // only the live readers above are required to reject them.
  assert.equal(tabA.entries['rovai.web.edits.v1'] !== undefined, true)
  assert.equal(tabB.entries['rovai.web.edits.v1'] !== undefined, true)
  assert.equal(Object.keys(presentation.entries).some(key => key.startsWith(`rovai.presentation:${manifest.presentation_scope}:`)), true)
})

async function assertNoOldRead (promise, label) {
  try {
    const value = await promise
    assert.equal(value, null, `${label}: old record was imported`)
  } catch (error) {
    assert.match(String(error?.message ?? error), /无法打开浏览器|fake database missing/u, label)
  }
}

test('B0 freeze retains its historical limits while the current hard cut rejects it', async () => {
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
  assert.equal(manifest.claims.new_end_behavior_asserted, false, 'the B0 manifest records only its historical non-claim')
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
