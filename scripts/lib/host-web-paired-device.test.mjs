// 登录设备（paired login device）E3：真 Host + 生产 Web + 390×844 手机仿真。
//
// 这个文件分两层，都不注入 fixture DOM、不伪造认证：
//  1) HTTP 合同：真 Host 上登录/兑票登记设备 → Owner 列表 → 撤销 → 手机下一请求 401
//     session_required → 重开列表显示 revokedAt → 已撤销 deviceId 再登录 device_revoked；
//  2) 生产页面：Owner 桌面 1440×920 + 手机 390×844 两个隔离 Chrome 档案，手机扫码兑票，
//     Owner 设置页看到设备行，撤销后手机 SSE 断开回到登录页，并落截图/JSON 凭证。
//
// 构建物缺失时显式 skip；workflow 用 TAP 的 `# skipped 0` 守卫，skip 不算通过。
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { launchHost, within } from './host-test-client.mjs'
import { launchAcceptanceBrowser, signInWithAdministratorToken } from './host-web-browser.mjs'
import { coreDataDirectoryArguments, removeEphemeralRuntimeCampFilesRoot } from './runtime-camp-files-root.mjs'

const repository = resolve(import.meta.dirname, '../..')
const PHONE = Object.freeze({ width: 390, height: 844, scale: 3, safeTop: 47, safeBottom: 34 })
const HEX_DEVICE = /^[a-f0-9]{64}$/

async function reviewChrome() {
  const candidates = [
    process.env.LOOM_TEST_CHROME,
    process.env.LOOM_REVIEW_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/home/ubuntu/.local/bin/google-chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ].filter(candidate => typeof candidate === 'string' && candidate !== '')
  for (const candidate of candidates) {
    if (await access(candidate).then(() => true, () => false)) return candidate
  }
  return null
}

function hostBinary() {
  return process.env.LOOM_HOST_BIN ?? join(repository, 'target/debug', process.platform === 'win32' ? 'loom-host.exe' : 'loom-host')
}

async function launchFixtureHost(binary, dataDir) {
  const host = launchHost(binary, [
    ...coreDataDirectoryArguments(dataDir),
    '--skill-library-root', join(dataDir, 'skills'),
    '--mcp-config-path', join(dataDir, 'mcp.json')
  ], { cwd: repository })
  // A fresh authority can take longer than one RPC on an I/O-bound VM.
  // Bound initialization separately; each authenticated request still has its 15s deadline.
  await within(host.ready, 60_000, 'Fresh Host authority initialization')
  return host
}

async function login(origin, body) {
  const response = await fetch(`${origin}/api/v1/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocolVersion: 6, ...body })
  })
  return { response, body: await response.json().catch(() => ({})) }
}

async function authorized(origin, token, path, options = {}) {
  return fetch(`${origin}/api/v1/${path}`, {
    ...options,
    headers: { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${token}`, ...options.headers }
  })
}

test('paired login devices survive real Host list/revoke/relogin boundaries', { timeout: 180_000 }, async t => {
  const binary = hostBinary()
  if (!await access(binary).then(() => true, () => false)) {
    t.skip(`Requires a built Host at ${binary}; run cargo build -p loom-host`)
    return
  }
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'loom-paired-http-')))
  const dataDir = join(fixture, 'core')
  const uiDirectory = join(fixture, 'web-ui')
  const output = process.env.LOOM_PAIRED_OUTPUT ?? join(fixture, 'evidence')
  await mkdir(uiDirectory, { recursive: true })
  await mkdir(output, { recursive: true })
  await writeFile(join(uiDirectory, 'index.html'), '<!doctype html><title>paired-device HTTP fixture</title>\n')
  let host
  try {
    host = await launchFixtureHost(binary, dataDir)
    const service = await host.request('host.web.start', { listen: '127.0.0.1:0', uiDirectory })

    const ownerLogin = await login(service.origin, { administratorToken: service.administratorToken })
    assert.equal(ownerLogin.response.status, 200, 'owner login')
    assert.match(ownerLogin.body.deviceId, HEX_DEVICE, 'the Host assigns the owner browser a device id')

    const ticket = await host.request('host.web.loginTicket')
    const phoneLogin = await fetch(`${service.origin}/api/v1/login-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocolVersion: 6, ticket: ticket.ticket, deviceLabel: 'iPhone 390×844' })
    })
    assert.equal(phoneLogin.status, 200, 'phone ticket login')
    const phone = await phoneLogin.json()
    assert.match(phone.deviceId, HEX_DEVICE, 'ticket login returns a device id')
    assert.notEqual(phone.deviceId, ownerLogin.body.deviceId)

    const before = await authorized(service.origin, ownerLogin.body.token, 'devices')
    assert.equal(before.status, 200)
    const beforeBody = await before.json()
    const phoneRow = beforeBody.devices.find(device => device.deviceId === phone.deviceId)
    assert.ok(phoneRow, 'owner sees the phone device')
    assert.equal(phoneRow.label, 'iPhone 390×844')
    assert.equal(phoneRow.revokedAt, null)
    assert.equal(phoneRow.online, true)
    assert.ok(Number.isSafeInteger(phoneRow.pairedAt) && Number.isSafeInteger(phoneRow.lastUsedAt))
    assert.ok(phoneRow.lastUsedAt >= phoneRow.pairedAt)

    const revoked = await authorized(service.origin, ownerLogin.body.token, `devices/${phone.deviceId}/revoke`, { method: 'POST' })
    assert.equal(revoked.status, 200)
    const receipt = await revoked.json()
    assert.equal(receipt.deviceId, phone.deviceId)
    assert.ok(Number.isSafeInteger(receipt.revokedAt) && receipt.revokedAt >= phoneRow.pairedAt)

    const denied = await authorized(service.origin, phone.token, 'capabilities')
    assert.equal(denied.status, 401, 'revoked device session is rejected on its next request')
    assert.equal((await denied.json()).error?.code, 'session_required')

    const after = await (await authorized(service.origin, ownerLogin.body.token, 'devices')).json()
    const afterRow = after.devices.find(device => device.deviceId === phone.deviceId)
    assert.ok(afterRow, 'the revoked row remains visible')
    assert.equal(afterRow.revokedAt, receipt.revokedAt)
    assert.equal(afterRow.online, false)

    const retried = await login(service.origin, { administratorToken: service.administratorToken, deviceId: phone.deviceId, deviceLabel: 'iPhone 390×844' })
    assert.equal(retried.response.status, 401, 'a revoked device id cannot sign in again')
    assert.equal(retried.body.error?.code, 'device_revoked')

    await writeFile(join(output, 'paired-device-http.json'), JSON.stringify({
      passed: true, ownerDeviceId: ownerLogin.body.deviceId, phoneDeviceId: phone.deviceId,
      label: phoneRow.label, pairedAt: phoneRow.pairedAt, lastUsedAt: phoneRow.lastUsedAt,
      revokedAt: receipt.revokedAt, nextRequestStatus: denied.status, reloginStatus: retried.response.status
    }, null, 2) + '\n')
    console.log(JSON.stringify({ channel: 'automatic_acceptance', scope: 'paired-device-http', stage: 'done', phoneDeviceId: phone.deviceId, evidence: join(output, 'paired-device-http.json') }))
  } catch (error) {
    throw new Error(`paired-device HTTP acceptance failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await host?.close().catch(() => {})
    await removeEphemeralRuntimeCampFilesRoot(dataDir).catch(() => {})
    if (!process.env.LOOM_PAIRED_KEEP) await rm(fixture, { recursive: true, force: true }).catch(() => {})
    else console.log(JSON.stringify({ channel: 'automatic_acceptance', kept: fixture }))
  }
})

test('phone 390x844 sees and revokes a paired login device on the production Web', { timeout: 240_000 }, async t => {
  const binary = hostBinary()
  const uiDirectory = process.env.LOOM_WEB_UI ?? join(repository, 'out/web')
  const executable = await reviewChrome()
  for (const [label, path] of [['Host', binary], ['production Web build', join(uiDirectory, 'index.html')], ['Chrome', executable]]) {
    if (path === null || !await access(path).then(() => true, () => false)) {
      t.skip(`Requires a built ${label}; run pnpm build:web + cargo build -p loom-host and set LOOM_TEST_CHROME`)
      return
    }
  }

  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'loom-paired-phone-')))
  const dataDir = join(fixture, 'core')
  const ownerProfile = join(fixture, 'chrome-owner')
  const phoneProfile = join(fixture, 'chrome-phone')
  const output = process.env.LOOM_PAIRED_OUTPUT ?? join(fixture, 'evidence')
  await mkdir(output, { recursive: true })
  console.log(JSON.stringify({ channel: 'automatic_acceptance', scope: 'paired-device-phone', dataDir, uiDirectory, chrome: executable, profiles: [ownerProfile, phoneProfile], evidence: output }))
  let host, owner, phone
  let stage = 'startup'
  try {
    host = await launchFixtureHost(binary, dataDir)
    const service = await host.request('host.web.start', { listen: '127.0.0.1:0', uiDirectory })

    stage = 'owner login'
    owner = await launchAcceptanceBrowser({
      executable,
      args: ['--headless=new', `--user-data-dir=${ownerProfile}`, '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', 'about:blank']
    })
    // This acceptance asserts Chinese copy; select Chinese rather than inheriting the CI runner's English locale.
    await owner.send('Emulation.setUserAgentOverride', {
      userAgent: await owner.evaluate('navigator.userAgent'), acceptLanguage: 'zh-CN,zh;q=0.9'
    })
    await owner.send('Page.navigate', { url: service.origin })
    await signInWithAdministratorToken(owner, service.administratorToken, { timeoutMs: 30_000 })
    await owner.wait(`document.querySelector('.web-login-overlay') === null && document.querySelector('.ln-app') !== null`)
    assert.equal(await owner.evaluate('document.documentElement.lang'), 'zh-CN')

    const openLoginSessions = async (client) => {
      await client.send('Page.navigate', { url: `${service.origin}/?section=devices` })
      await client.wait(`document.querySelector('.ln-app') !== null && document.querySelector('.ln-device-tabs') !== null`)
      await client.click(`[...document.querySelectorAll('.ln-device-tabs button')].find(button => button.textContent.includes('登录会话'))`)
      await client.wait(`document.querySelector('.ln-settings .ln-paired-devices') !== null`)
    }

    stage = 'owner opens 登录会话'
    await openLoginSessions(owner)
    await owner.wait(`document.querySelectorAll('.ln-paired-device').length >= 1`)

    stage = 'phone ticket pairing'
    const ticket = await host.request('host.web.loginTicket')
    phone = await launchAcceptanceBrowser({
      executable,
      args: ['--headless=new', `--user-data-dir=${phoneProfile}`, '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', 'about:blank']
    })
    await phone.send('Emulation.setDeviceMetricsOverride', { width: PHONE.width, height: PHONE.height, deviceScaleFactor: PHONE.scale, mobile: true })
    await phone.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
    await phone.send('Emulation.setUserAgentOverride', {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      acceptLanguage: 'zh-CN,zh;q=0.9',
      platform: 'iPhone'
    })
    await phone.send('Page.navigate', { url: `${service.origin}/#login-ticket=${ticket.ticket}` })
    await phone.wait(`document.querySelector('.web-login-overlay') === null && document.querySelector('.ln-app') !== null`)
    assert.equal(await phone.evaluate('document.documentElement.lang'), 'zh-CN')

    const phoneDeviceId = await phone.evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('loom-web-device-v1', 1)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const get = open.result.transaction('devices', 'readonly').objectStore('devices').get(location.origin)
        get.onerror = () => reject(get.error)
        get.onsuccess = () => resolve(get.result?.deviceId ?? null)
      }
    })`)
    assert.match(phoneDeviceId, HEX_DEVICE, 'the phone persisted the Host-issued device id')

    stage = 'owner sees the new device'
    await owner.wait(`document.querySelectorAll('.ln-paired-device').length >= 2`, 25_000)
    const row = await owner.evaluate(`(() => {
      const row = [...document.querySelectorAll('.ln-paired-device')].find(row => row.dataset.deviceId === ${JSON.stringify(phoneDeviceId)})
      if (!row) return null
      return { text: row.textContent, state: row.dataset.deviceState, action: row.querySelector('.ln-action')?.textContent }
    })()`)
    assert.ok(row, 'the phone row appears in the owner list')
    assert.match(row.text, /最近使用/)
    assert.equal(row.state, 'active')
    assert.equal(row.action, '撤销登录')

    stage = 'phone settings geometry at 390x844'
    await openLoginSessions(phone)
    await phone.wait(`document.querySelectorAll('.ln-paired-device').length >= 1`)
    const layout = await phone.evaluate(`(() => {
      const rect = node => { const r = node.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } }
      const section = document.querySelector('.ln-paired-devices')
      const row = section.querySelector('.ln-paired-device')
      const action = row?.querySelector('.ln-action')
      return {
        viewport: { width: innerWidth, height: innerHeight },
        overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
        section: rect(section), row: row ? rect(row) : null, action: action ? rect(action) : null
      }
    })()`)
    assert.equal(layout.viewport.width, PHONE.width)
    assert.equal(layout.viewport.height, PHONE.height)
    assert.ok(layout.overflow <= PHONE.width, `the phone settings never scroll sideways: ${layout.overflow}`)
    assert.ok(layout.row && layout.row.right <= PHONE.width + 0.5, `the device row stays inside 390px: ${JSON.stringify(layout.row)}`)
    assert.ok(layout.action && layout.action.height >= 44, `the revoke action keeps a 44px touch target: ${JSON.stringify(layout.action)}`)
    assert.ok(layout.action && layout.action.right <= PHONE.width + 0.5, 'the revoke action stays reachable')
    assert.ok(layout.action && layout.action.top < PHONE.height, `the first revoke action is visible without scrolling: ${JSON.stringify(layout.action)}`)
    await phone.capture(join(output, 'phone-390x844-paired-devices.png'))

    stage = 'owner revokes the phone'
    await owner.click(`[...document.querySelectorAll('.ln-paired-device')].find(row => row.dataset.deviceId === ${JSON.stringify(phoneDeviceId)})?.querySelector('.ln-action')`)
    await owner.wait(`document.querySelector('.ln-room-dialog') !== null`)
    const beforeRevoke = phone.responses.length
    await owner.click(`[...document.querySelectorAll('.ln-room-dialog .ln-action.is-danger')].find(button => button.textContent.includes('撤销登录'))`)
    await owner.wait(`(() => {
      const row = [...document.querySelectorAll('.ln-paired-device')].find(row => row.dataset.deviceId === ${JSON.stringify(phoneDeviceId)})
      return row?.dataset.deviceState === 'revoked' && row.textContent.includes('已撤销')
    })()`, 20_000)
    await owner.capture(join(output, 'desktop-owner-revoked.png'))

    stage = 'phone SSE closes and the next request is 401'
    await phone.wait(`document.querySelector('.web-login-overlay') !== null`, 25_000)
    const afterRevoke = phone.responses.slice(beforeRevoke)
    const unauthorized = afterRevoke.filter(response => response.status === 401)
    assert.ok(unauthorized.length > 0, 'the revoked phone receives a 401, not a silent stale UI')
    // Reads no longer wait for the live stream, so any request may meet the 401 first;
    // what must hold is that the revoked session never opens another live stream.
    assert.ok(!afterRevoke.some(response => response.path === '/api/v1/events' && response.status === 200), 'a revoked session cannot reopen the SSE stream')
    await phone.capture(join(output, 'phone-390x844-revoked-login.png'))

    stage = 'phone signs in once with a fresh ticket'
    const ticketAgain = await host.request('host.web.loginTicket')
    await phone.send('Page.navigate', { url: `${service.origin}/#login-ticket=${ticketAgain.ticket}` })
    await phone.wait(`document.querySelector('.web-login-overlay') === null && document.querySelector('.ln-app') !== null`, 25_000)
    const phoneDeviceIdAfter = await phone.evaluate(`new Promise((resolve, reject) => {
      const open = indexedDB.open('loom-web-device-v1', 1)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const get = open.result.transaction('devices', 'readonly').objectStore('devices').get(location.origin)
        get.onerror = () => reject(get.error)
        get.onsuccess = () => resolve(get.result?.deviceId ?? null)
      }
    })`)
    assert.match(phoneDeviceIdAfter, HEX_DEVICE, 'the phone persists a fresh Host-issued device id after one relogin')
    assert.notEqual(phoneDeviceIdAfter, phoneDeviceId, 'one relogin does not resurrect the revoked device id')
    await openLoginSessions(phone)
    await phone.capture(join(output, 'phone-390x844-relogin-devices.png'))
    await owner.wait(`[...document.querySelectorAll('.ln-paired-device')].some(row => row.dataset.deviceId === ${JSON.stringify(phoneDeviceIdAfter)} && row.dataset.deviceState === 'active')`, 25_000)
    await owner.capture(join(output, 'desktop-owner-after-relogin.png'))

    stage = 'phone native settings memory feed, search and inline edit'
    await t.test('native phone settings filters the single-column memory feed and edits in place', async () => {
      const members = await host.request('members.list')
      const member = members.find(row => row.presence === 'present') ?? members[0]
      assert.ok(member?.agentId, 'Core must expose a seeded assistant for companion memory')
      const body = '手机设置记忆单列与原位编辑的真实回归记录'
      const created = await host.request('memory.create', { commandId: randomUUID(), command: {
        scope: 'companion', kind: 'preference', body, retrievalKeys: ['手机设置回归'],
        companionAgentId: member.agentId, relationshipAgentIds: [], direction: null, directedActorAgentId: null, reviewAfter: null
      } })
      assert.equal(created.status, 'applied', 'seed one real memory through the isolated Core')
      await phone.send('Page.navigate', { url: `${service.origin}/?section=memory` })
      await phone.wait(`document.querySelector('.ln-settings .ln-memory-library.ln-mem-feed-page[data-startup-status="ready"]') !== null`)
      const search = '.ln-memory-library input[type="search"]'
      await phone.click(`document.querySelector(${JSON.stringify(search)})`)
      await phone.send('Input.insertText', { text: body })
      const memoryRow = `[...document.querySelectorAll('.ln-memory-library .ln-mem-card')].find(row => row.textContent.includes(${JSON.stringify(body)}))`
      await phone.wait(`!!(${memoryRow})`)
      const memoryId = await phone.evaluate(`(${memoryRow})?.dataset.memoryId ?? null`)
      assert.ok(memoryId, 'the filtered memory card exposes data-memory-id')
      const cardById = `document.querySelector(${JSON.stringify(`.ln-memory-library .ln-mem-card[data-memory-id="${memoryId}"]`)})`
      assert.ok(await phone.evaluate('Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)') <= PHONE.width, 'phone memory feed stays inside 390px')
      await phone.click(`(${cardById})?.querySelector('[data-testid^="memory-revise-"]')`)
      await phone.wait(`(() => { const card = ${cardById}; const editor = card?.querySelector('textarea.ln-mem-inline-input'); return editor?.value === ${JSON.stringify(body)} })()`)
      assert.ok(await phone.evaluate('Math.max(document.documentElement.scrollWidth, document.body.scrollWidth)') <= PHONE.width, 'phone inline memory editor stays inside 390px')
      await phone.capture(join(output, 'phone-390x844-native-memory-detail.png'))
      await phone.click(`[...(${cardById})?.querySelectorAll('.ln-mem-inline-actions button') ?? []].find(btn => btn.textContent.includes('取消'))`)
      await phone.wait(`(() => { const card = ${cardById}; return Boolean(card) && !card.querySelector('textarea.ln-mem-inline-input') && card.textContent.includes(${JSON.stringify(body)}) })()`)
      assert.equal(await phone.evaluate(`document.querySelector(${JSON.stringify(search)}).value`), body, 'Cancel preserves the search')
      assert.equal(await phone.evaluate(`!!(${memoryRow})`), true, 'the real record remains in the filtered feed after cancelling inline edit')
      await phone.capture(join(output, 'phone-390x844-native-memory-list-back.png'))
    })

    await writeFile(join(output, 'paired-device-phone.json'), JSON.stringify({
      passed: true, phoneDeviceId, phoneDeviceIdAfter, viewport: layout.viewport, overflow: layout.overflow,
      row: layout.row, action: layout.action, ownerRow: row, unauthorized,
      relogin: 'one-fresh-ticket-success'
    }, null, 2) + '\n')
    console.log(JSON.stringify({ channel: 'automatic_acceptance', scope: 'paired-device-phone', stage: 'done', phoneDeviceId, overflow: layout.overflow, action: layout.action, unauthorized: unauthorized.slice(-3), evidence: output }))
  } catch (error) {
    throw new Error(`paired-device phone acceptance failed at "${stage}": ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await phone?.close().catch(() => {})
    await owner?.close().catch(() => {})
    await host?.close().catch(() => {})
    await removeEphemeralRuntimeCampFilesRoot(dataDir).catch(() => {})
    if (!process.env.LOOM_PAIRED_KEEP) await rm(fixture, { recursive: true, force: true }).catch(() => {})
    else console.log(JSON.stringify({ channel: 'automatic_acceptance', kept: fixture }))
  }
})
