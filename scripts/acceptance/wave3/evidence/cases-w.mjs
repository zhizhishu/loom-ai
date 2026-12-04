import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir, stat, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { inspectExport } from './export-inspection.mjs'

const quoted = JSON.stringify
const button = (text, scope = 'document') => `[...${scope}.querySelectorAll('button')].find(e => e.textContent.trim() === ${quoted(text)} || e.getAttribute('aria-label') === ${quoted(text)})`
const blocked = message => { throw Object.assign(Error(message), { blocked: true }) }
function requireValue(value, message) { if (!value) blocked(message); return value }
export async function click(c, text, scope) { await c.browser.click(button(text, scope)) }
export async function fill(c, selector, value) {
  await c.browser.evaluate(`(() => { const e=document.querySelector(${quoted(selector)}); if(!e) throw Error('Missing input'); const setter=Object.getOwnPropertyDescriptor(e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,'value').set; setter.call(e,${quoted(value)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); })()`)
}
async function text(c, value, scope = 'document.body') {
  if (scope.includes('#settings-')) scope += "?.closest('section')"
  await c.browser.wait(`${scope}?.innerText.includes(${quoted(value)})`)
}
async function navigate(c, suffix = '') { await c.browser.navigate(c.fixture.origin + '/' + suffix) }
async function account(c) { await navigate(c, '?section=account'); await c.browser.wait('document.querySelector("#settings-auth-account")') }
async function identity(c, role) {
  // Do not navigate away while OAuth/password ticket redemption is in flight.
  await c.browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden])")', 30000)
  await account(c)
  await text(c, role === 'owner' ? '管理员' : '成员', 'document.querySelector("#settings-auth-account")')
  c.identity = role
}
async function logout(c) {
  // A real UI logout, never a forged session or response. Missing control is an assertion failure.
  await account(c); await click(c, '退出当前连接'); await c.browser.wait('document.querySelector(".web-login")'); c.identity = null
}
async function owner(c) {
  if (await c.browser.evaluate('!!document.querySelector(".web-login")')) c.identity = null
  if (c.identity === 'owner') return
  if (c.identity) await logout(c)
  c.fixture.provider.select('owner')
  await click(c, '使用 GitHub 登录'); await identity(c, 'owner')
}
async function loginA(c) {
  requireValue(c.aRegistered, 'W06 member registration prerequisite missing')
  if (await c.browser.evaluate('!!document.querySelector(".web-login")')) c.identity = null
  if (c.identity === 'a') return
  if (c.identity) await logout(c)
  await c.browser.wait('!!document.querySelector("#web-login-account")', 15000)
  await fill(c, '#web-login-account', c.aAccount); await fill(c, '#web-login-password', c.aPassword)
  await c.browser.click('document.querySelector(".web-login form button[type=submit]")')
  await identity(c, 'member'); c.identity = 'a'
}
async function invite(c, note) {
  await owner(c); await account(c)
  const scope = 'document.querySelector("section[aria-label=邀请]")'
  await fill(c, 'section[aria-label="邀请"] input', note)
  await fill(c, 'section[aria-label="邀请"] input[inputmode="numeric"]', '1')
  await click(c, '生成邀请', scope)
  await text(c, '这个邀请只显示一次')
  const token = await c.browser.evaluate('document.querySelector("section[aria-label=邀请] .ln-review-card pre")?.textContent')
  assert.ok(typeof token === 'string' && token.length > 0, 'UI invitation token absent')
  c.secrets.push(token)
  return token
}
async function session(c) {
  return c.browser.evaluate(`new Promise((resolve,reject)=>{const r=indexedDB.open('rovai-web-auth-v1',1);r.onerror=()=>reject(Error('Session storage unavailable'));r.onsuccess=()=>{const db=r.result;const q=db.transaction('sessions').objectStore('sessions').get(location.origin);q.onsuccess=()=>{db.close();resolve(q.result?.token ?? null)};q.onerror=()=>{db.close();reject(Error('Session read failed'))}}})`)
}
export async function api(c, path, { method = 'GET', body, token } = {}) {
  token ??= await session(c)
  if (token !== '') assert.ok(typeof token === 'string' && token.length > 0, 'Actual authenticated browser session required')
  if(token && !c.secrets.includes(token))c.secrets.push(token)
  const reply = await fetch(c.fixture.origin + '/api/v1/' + path, { method, redirect: 'manual', signal: AbortSignal.timeout(30000),
    headers: { Origin: c.fixture.origin, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const bytes = Buffer.from(await reply.arrayBuffer())
  let json; try { json = JSON.parse(bytes.toString('utf8')) } catch {}
  return { status: reply.status, bytes, json, type: reply.headers.get('content-type') }
}
async function statusEvidence(c, name, status, wanted) {
  await c.receipt(name, { status, expectedStatus: wanted })
  await c.terminalStatus(name, status, wanted)
  assert.equal(status, wanted, 'Unexpected HTTP status')
}
async function room(c) {
  requireValue(c.roomCreated, 'W07 room prerequisite missing'); await loginA(c)
  await navigate(c)
  await c.browser.click(`[...document.querySelectorAll('.ln-conversation-row')].find(e=>e.textContent.includes('验收房间 A'))`)
  await text(c, '验收房间 A', 'document.querySelector(".ln-chat-header")')
  await c.browser.wait('!document.body.innerText.includes("正在读取对话") && !!document.querySelector(".ln-composer textarea")', 20000)
}
async function downloads(c, action) {
  const dir = join(c.fixture.root, 'downloads'); await mkdir(dir, { recursive: true })
  await c.browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir, eventsEnabled: true })
  const before = new Set(await readdir(dir)); await action()
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const names = (await readdir(dir)).filter(name => !before.has(name))
    if (names.length && !names.some(name => name.endsWith('.crdownload'))) {
      const path = join(dir, names[0]); if ((await stat(path)).size) return path
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw Error('Browser download completion unproven')
}
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
async function inspectA(c) {
  await owner(c); await account(c)
  const row = `[...document.querySelectorAll('section[aria-label=用户] article')].find(e=>e.textContent.includes(${quoted(c.aAccount)}))`
  await c.browser.click(button('查看成员内容', `(${row})`))
  await c.browser.wait('document.querySelector("#settings-admin-tables")')
}

export async function W01(c) {
  await navigate(c)
  await text(c, '使用 GitHub 认领并绑定管理员')
  assert.equal(await c.browser.evaluate('!!document.querySelector(".web-login-language")'), true)
  assert.equal(await c.browser.evaluate('!!document.querySelector("#web-login-password-confirm")'), false)
  const policy = await api(c, 'auth/status', { token: '' })
  assert.equal(policy.json.publicRegistration, false)
  await c.shots('unclaimed', true)
}
export async function W02(c) {
  const reply = await api(c, 'login', { method: 'POST', token: '', body: { protocolVersion: 5, administratorToken: c.fixture.legacyToken } })
  await statusEvidence(c, 'legacy-login', reply.status, 404)
  assert.equal(await c.browser.evaluate('!!document.querySelector(".web-login")'), true)
  // Inspect the real compatibility input (it may live in collapsed details).
  const control = await c.browser.evaluate('!!document.querySelector(".web-login #administrator-token")')
  if (!control) {
    await c.shots('legacy-entry-missing-unchanged-login')
    throw Object.assign(Error('Legacy administrator-token login entry missing from product UI'), { code: 'W02_LEGACY_UI_MISSING' })
  }
  await c.browser.evaluate('document.querySelector("#administrator-token").closest("details")?.setAttribute("open", "")')
  await fill(c, '#administrator-token', c.fixture.legacyToken)
  await c.browser.click('document.querySelector("#administrator-token").closest("form").querySelector("button[type=submit]")')
  await c.browser.wait('!!document.querySelector(".web-login [role=alert]")')
  assert.equal(await c.browser.evaluate('!!document.querySelector(".web-authenticated-shell:not([hidden])")'), false)
  await c.shots('legacy-ui-rejected')
}
export async function W03(c) {
  c.fixture.provider.select('owner')
  await fill(c, '.web-login input[type=password]', c.fixture.claimCode)
  await click(c, '使用 GitHub 认领并绑定管理员')
  await identity(c, 'owner'); c.ownerClaimed = true
  await c.shots('github-claim-simulated', true)
}
export async function W04(c) {
  requireValue(c.ownerClaimed, 'W03 owner claim missing'); await owner(c); await account(c)
  await click(c, '开启成员登录'); await c.browser.wait('[...document.querySelectorAll("[role=alertdialog]")].some(e=>e.getAttribute("aria-label")==="确认管理操作")')
  const before = await api(c, 'admin/settings'); assert.equal(before.json.settings.allowMemberLogin, false)
  await click(c, '确认', 'document.querySelector("[role=alertdialog]")')
  await text(c, '关闭成员登录'); assert.equal((await api(c, 'admin/settings')).json.settings.allowMemberLogin, true)
  c.gateOpen = true; await c.shots('gate-enabled')
}
export async function W05(c) {
  requireValue(c.gateOpen, 'W04 open gate missing')
  c.inviteA = await invite(c, '验收成员 A')
  await text(c, '未使用'); await c.shots('invite-once')
  c.inviteB = await invite(c, '验收成员 B')
}
export async function W06(c) {
  requireValue(c.inviteA, 'W05 invitation missing'); await logout(c)
  await navigate(c, '#invite=' + encodeURIComponent(c.inviteA))
  await c.browser.wait('document.querySelector("#web-login-password-confirm")')
  await c.shots('invite-register', true)
  await fill(c, '#web-login-account', c.aAccount); await fill(c, '#web-login-password', c.aPassword); await fill(c, '#web-login-password-confirm', c.aPassword)
  await click(c, '注册并登录'); await identity(c, 'member'); c.aRegistered = true; c.identity = 'a'
  await logout(c); await loginA(c)
  assert.equal(await c.browser.evaluate('!!document.querySelector("#settings-admin-scope")'), false)
  await c.shots('member-password-login', true)
}
export async function W07(c) {
  await loginA(c); await navigate(c)
  await click(c, '新建群聊')
  await c.browser.wait('document.querySelector("[data-testid=room-mode-group]")')
  if (await c.browser.evaluate('document.querySelectorAll(".ln-room-person input").length < 2')) {
    const created = await api(c, 'request', { method: 'POST', body: { operation: 'members.create', params: { commandId: randomUUID(), command: { displayName: '验收同伴', teamRole: '助手', professionalResponsibilities: '协助验收。', personalityTraits: ['严谨'], workingPrinciples: '如实回应。', growthTopic: '' } } } })
    assert.equal(created.status, 200)
    await navigate(c); await click(c, '新建群聊')
    await c.browser.wait('document.querySelector("[data-testid=room-mode-group]")')
    await c.browser.wait('document.querySelectorAll(".ln-room-person input").length >= 2')
  }
  await c.browser.click('document.querySelector("[data-testid=room-mode-group]")')
  await fill(c, 'input[aria-label="群聊名称"]', '验收房间 A')
  await c.browser.evaluate(`(() => { const boxes = [...document.querySelectorAll('.ln-room-person input')]; for (const box of boxes) { if (document.querySelectorAll('.ln-room-person input:checked').length >= 2) break; if (!box.checked) box.click() } })()`)
  await c.browser.click('document.querySelector("[data-testid=room-submit]")')
  await text(c, '验收房间 A', 'document.querySelector(".ln-chat-header")')
  await fill(c, '.ln-composer textarea', '验收消息 A')
  await click(c, '发送消息'); await text(c, '验收消息 A', 'document.querySelector(".ln-transcript")')
  c.roomCreated = true; await c.shots('room-message', true)
}
export async function W08(c) {
  await room(c)
  requireValue(c.options.pdf && c.options.image, 'Supply --pdf and --image fixture files')
  c.originals = [c.options.pdf, c.options.image]
  await c.browser.setFiles('.ln-composer input[type=file]', c.originals)
  await c.browser.wait('document.querySelectorAll(".ln-pending-attachment").length >= 2')
  // Observe actual progress before clicking send, avoiding a polling race for
  // small files. This records state transitions, never supplies a fake progress UI.
  await c.browser.evaluate(`(() => {window.__wave3UploadProgress=false; const o=new MutationObserver(()=>{if(document.querySelector('progress[aria-label=上传进度]'))window.__wave3UploadProgress=true});o.observe(document,{subtree:true,childList:true});window.__wave3UploadObserver=o})()`)
  await click(c, '发送消息')
  await c.browser.wait('window.__wave3UploadProgress===true', 10000)
  await c.browser.evaluate('window.__wave3UploadObserver.disconnect()')
  // Progress belongs to the continuous video; capture only settled completion.
  await c.browser.wait('document.querySelectorAll(".ln-message-files .ln-file-card").length >= 2', 30000)
  await c.shots('uploaded', true)
  const users = await api(c, 'auth/me'); c.aUserId = users.json.user.id ?? users.json.user.userId
  const tenant = join(c.fixture.data, 'users', c.aUserId, 'core', 'uploads')
  const files = [], paths = []
  async function walk(path) { for (const e of await readdir(path, { withFileTypes: true })) { const p = join(path, e.name); if (e.isDirectory()) await walk(p); else if(e.isFile()) { paths.push(p); files.push(sha(await readFile(p))) } } }
  await walk(tenant)
  for (const path of c.originals) assert.ok(files.includes(sha(await readFile(path))), 'Upload must land in member directory')
  await c.terminalCommand('sha256sum', paths, 'TENANT-UPLOADS')
  c.uploaded = true; await c.receipt('tenant-uploads', { userId: c.aUserId, hashes: files })
}
export async function W09(c) {
  await room(c)
  if (c.options.w09Before) await c.importBefore(c.options.w09Before)
  // No request interception or synthetic file: drive the actual paste handler.
  await c.browser.evaluate(`(() => { const e=document.querySelector('.ln-composer textarea'); e.focus(); const data=new DataTransfer(); data.setData('text/plain','长文本验收。'.repeat(4000)); e.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data})); })()`)
  await c.browser.wait('document.querySelector(".ln-pending-attachment, .ln-composer .attachment-card")', 10000)
  assert.ok(await c.browser.evaluate('document.querySelector(".ln-composer textarea").value.length < 20000'), 'Long text must become attachment rather than remain inline')
  await c.shots('after', true)
  requireValue(c.options.w09Before, 'Genuine pre-fix W09_before evidence and provenance required; no fabricated before image')
}
export async function W10(c) {
  requireValue(c.uploaded, 'W08 uploaded attachments missing'); await room(c)
  // Passive CDP observation only; no patching application fetch or responses.
  c.browser.downloadObservation.source=null;c.browser.downloadObservation.url=null
  const path = await downloads(c, async () => {
    await c.browser.wait('document.querySelector(".ln-message-files .ln-file-card")', 15000)
    await c.browser.click('document.querySelector(".ln-message-files .ln-file-card")')
    if (await c.browser.wait('document.querySelector(".file-download-action:not(:disabled)")', 1500).then(() => true).catch(() => false)) {
      await click(c, '下载文件')
    }
  })
  const actual = sha(await readFile(path)); assert.ok((await Promise.all(c.originals.map(async p => sha(await readFile(p))))).includes(actual))
  await c.receipt('download-hash', { sha256: actual, originalMatches: true }); await c.terminalHash(path)
  c.aToken = await session(c)
  assert.ok(typeof c.aToken === 'string' && c.aToken.length > 0)
  c.secrets.push(c.aToken)
  c.aDownloadSource = c.browser.downloadObservation.source
  c.aDownloadUrl = c.browser.downloadObservation.url
  await c.shots('own-download')
  requireValue(c.aDownloadUrl, 'Actual native download URL observation unavailable')
}
export async function W11(c) {
  requireValue(c.inviteB && c.aDownloadSource, 'W05 B invitation and W10 A download source required')
  // B operations stay in the same continuous recorded page. Keep a separately
  // logged-in A device alive so the negative check is not merely an expired ticket.
  const main = c.browser, keeper = await c.newBrowser('a-ticket-keeper')
  c.browser = keeper; c.identity = null
  let ticket
  try {
    await navigate(c); await loginA(c)
    requireValue(c.aDownloadSource, 'Actual W10 download source request missing')
    ticket = await api(c, 'downloads', { method: 'POST', body: c.aDownloadSource })
    assert.equal(ticket.status, 200)
    // Positive A control on the SAME ticket before the foreign B request.
    await statusEvidence(c, 'a-ticket-control', (await api(c,ticket.json.url.replace('/api/v1/',''))).status,200)
  } finally { c.browser = main; c.identity = 'a' }
  await logout(c)
  await navigate(c, '#invite=' + encodeURIComponent(c.inviteB)); await fill(c, '#web-login-account', 'acceptance-b'); await fill(c, '#web-login-password', c.bPassword); await fill(c, '#web-login-password-confirm', c.bPassword)
  await click(c, '注册并登录'); await identity(c, 'member'); c.identity = 'b'; await navigate(c)
  assert.equal(await c.browser.evaluate('document.querySelector(".ln-sidebar")?.textContent.includes("验收房间 A")'), false)
  await c.shots('b-isolated-list')
  await statusEvidence(c, 'b-download-a', (await api(c, ticket.json.url.replace('/api/v1/', ''))).status, 403)
}
export async function W12(c) {
  requireValue(c.aRegistered, 'W06 member A missing'); await inspectA(c)
  await c.browser.evaluate('document.querySelectorAll("section[aria-labelledby=settings-admin-tables] details").forEach(e=>e.open=true)')
  await text(c, '验收房间 A', 'document.querySelector("#settings-admin-tables")')
  await text(c, 'title', 'document.querySelector("#settings-admin-tables")')
  await c.browser.wait('document.querySelectorAll("section[aria-labelledby=settings-admin-files] .ln-settings-row").length>=2')
  await c.shots('admin-inspect')
  const file = await downloads(c, async () => { await c.browser.click('document.querySelector("section[aria-labelledby=settings-admin-files] button")'); await c.browser.wait('document.querySelector("section[aria-label=查看成员内容] a[download]")'); await c.browser.click('document.querySelector("section[aria-label=查看成员内容] a[download]")') })
  requireValue(c.originals, 'Original W08 fixtures required for administrator download comparison')
  assert.ok((await Promise.all(c.originals.map(async p => sha(await readFile(p))))).includes(sha(await readFile(file))))
  await c.terminalHash(file)
}
export async function W13(c) {
  requireValue(c.aRegistered, 'W06 member A missing'); await inspectA(c)
  const path = await downloads(c, async () => { await click(c, '导出成员数据'); await c.browser.wait('document.querySelector("section[aria-label=查看成员内容] a[download]")'); await c.browser.click('document.querySelector("section[aria-label=查看成员内容] a[download]")') })
  await c.shots('admin-export')
  const { roots, business, format } = await inspectExport(c, path, c.options.zipInspection)
  await c.receipt('export-inspection', { format, roots, tableCount: business.length, campTitlePresent: true, credentialMatches: 0, jqExitCode: 0 })
}
export async function disableMemberA(c) {
  await navigate(c); await owner(c); await account(c)
  const row = `[...document.querySelectorAll('section[aria-label=用户] article')].find(e=>e.textContent.includes(${quoted(c.aAccount)}))`
  await c.browser.click(button('停用', `(${row})`)); await click(c, '确认', 'document.querySelector("[role=alertdialog]")'); await text(c, '已停用')
  c.aDisabled = true
  await c.shots('supplement-admin-disabled-member')
}
// Fixed, content-free progress marker. It carries no token, UI text or fixture path,
// so a failed run still reports exactly how far W14 got. Every stage writes its own
// exclusively-created receipt: a shared name would fail on the second write.
async function stage(c, name) { await c.receipt(`w14-stage-${name}`, { stage: name }) }
// A cancelled download's .crdownload only vanishes asynchronously; "absent" is the
// only acceptable silence, every other filesystem failure must surface.
async function statOrAbsent(path) { try { return await stat(path) } catch (error) { if (error?.code === 'ENOENT') return null; throw error } }

export async function W14(c) {
  requireValue(c.aRegistered && c.options.largeFile, 'W06 and --large-file (>=200 MiB registered member attachment) required')
  assert.ok((await stat(c.options.largeFile)).size >= 200 * 1024 * 1024, 'Large fixture too small')
  await loginA(c); await room(c)
  // Register through the real upload UI; server upload limits remain authoritative.
  await c.browser.setFiles('.ln-composer input[type=file]', [c.options.largeFile])
  await click(c, '发送消息')
  const name = c.options.largeFile.split(/[\\/]/).at(-1)
  await c.browser.wait(`[...document.querySelectorAll('.ln-file-card')].some(e=>e.textContent.includes(${quoted(name)}))`, 60000)
  const dir = join(c.fixture.root, 'downloads'); await mkdir(dir, { recursive: true })
  await c.browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir, eventsEnabled: true })
  const previousFiles = new Set(await readdir(dir))
  // The administrator signs in before the ticket is issued and before the shaper is
  // switched on: the disable must land inside the ticket's admission window, so its
  // cold browser start and asset loads never run against a globally throttled host.
  const member = c.browser, memberIdentity = c.identity
  const admin = await c.newBrowser('disable-admin')
  c.browser = admin; c.identity = null
  try { await navigate(c); await owner(c); await account(c) } catch (error) { c.browser = member; c.identity = memberIdentity; throw error }
  const adminIdentity = c.identity
  c.browser = member; c.identity = memberIdentity
  await stage(c, 'admin-session-ready')
  c.browser.downloadObservation.url=null
  let throttle = 'shaper+cdp'
  try {
    c.fixture?.setServerToClientBps?.(2 * 1024 * 1024)
    try { await c.browser.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: 1024 * 1024, uploadThroughput: -1 }) }
    catch (error) {
      // A CDP emulation failure is only tolerable while the loopback shaper still
      // throttles the transfer; never continue with no usable throttle at all.
      requireValue(c.fixture?.setServerToClientBps, 'CDP download throttling failed and no server-side shaper is available')
      throttle = 'shaper-only'
    }
    await c.browser.click(`[...document.querySelectorAll('.ln-file-card')].find(e=>e.textContent.includes(${quoted(name)}))`)
    if (!c.browser.downloadObservation.url && await c.browser.wait('document.querySelector(".file-download-action:not(:disabled)")', 1500).then(() => true).catch(() => false)) {
      await click(c, '下载文件')
    }
    for(let i=0;i<100 && !c.browser.downloadObservation.url;i++)await new Promise(resolve=>setTimeout(resolve,100))
    const oldTicket = requireValue(c.browser.downloadObservation.url, 'Actual native download request not observed')
    let partial
    for(let i=0;i<100;i++) {
      partial=(await readdir(dir)).find(n=>!previousFiles.has(n) && n.endsWith('.crdownload'))
      if(partial && (await stat(join(dir,partial))).size > 0) break
      await new Promise(resolve=>setTimeout(resolve,100))
    }
    assert.ok(partial, 'Must prove an active partial download before disabling')
    const beforeBytes = (await stat(join(dir,partial))).size
    assert.ok(beforeBytes > 0 && beforeBytes < (await stat(c.options.largeFile)).size)
    const aToken = await session(c)
    assert.ok(typeof aToken === 'string' && aToken.length > 0)
    c.secrets.push(aToken)
    await stage(c, 'download-in-progress')
    c.browser = admin; c.identity = adminIdentity
    try { await disableMemberA(c) } finally { c.browser = member; c.identity = memberIdentity }
    // The disable response is only returned after the member's live sessions are
    // revoked, so the interrupted ticket is re-requested here: before any UI wait
    // that could outlast the 120 s admission window and turn this probe into a 410.
    await statusEvidence(c, 'old-ticket', (await api(c, oldTicket.replace('/api/v1/', ''), { token: aToken })).status, 401)
    await stage(c, 'old-ticket-401')
    await member.wait('document.querySelector(".web-login")', 15000)
    await c.shots('disabled-download-interrupted')
    await stage(c, 'login-page-visible')
    // Chrome removes the cancelled .crdownload asynchronously. Poll for the removal,
    // but never relax the requirement: the partial must be gone and nothing completed.
    const deadline = Date.now() + 15000
    let partialStillExists = await statOrAbsent(join(dir,partial))
    while (partialStillExists && Date.now() < deadline) {
      await new Promise(resolve=>setTimeout(resolve,100))
      partialStillExists = await statOrAbsent(join(dir,partial))
    }
    const completed = (await readdir(dir)).filter(n=>!previousFiles.has(n) && !n.endsWith('.crdownload'))
    assert.equal(partialStillExists, null, 'Browser still downloading after disable')
    assert.equal(completed.length, 0, 'Revoked download must not complete')
    await c.receipt('download-interruption', { beforeBytes, partialRemoved: true, completed: false, throttle })
    await stage(c, 'interrupted-proven')
  } finally {
    c.fixture?.setServerToClientBps?.(0)
    await c.browser.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }).catch(() => {})
  }
  c.identity = null
  await owner(c); await inspectA(c); await text(c, 'user.status', 'document.querySelector("#settings-admin-audit")')
  await stage(c, 'audit-recorded')
}
export async function W15(c) {
  requireValue(c.aDisabled, 'W14 member disable prerequisite missing'); await inspectA(c)
  await c.browser.evaluate('document.querySelectorAll("section[aria-labelledby=settings-admin-tables] details").forEach(e=>e.open=true)')
  await text(c, '已停用'); await text(c, '验收房间 A', 'document.querySelector("#settings-admin-tables")')
  await c.shots('disabled-data-retained')
}
async function deviceId(browser) {
  const id = await browser.evaluate(`new Promise((resolve,reject)=>{const r=indexedDB.open('rovai-web-device-v1',1);r.onerror=()=>reject(Error('Device storage unavailable'));r.onsuccess=()=>{const db=r.result;const q=db.transaction('devices').objectStore('devices').get(location.origin);q.onsuccess=()=>{db.close();resolve(q.result?.deviceId ?? null)};q.onerror=()=>{db.close();reject(Error('Device read failed'))}}})`)
  assert.match(id ?? '', /^[a-f0-9]{64}$/, 'Actual paired device identifier required')
  return id
}
export async function retainDevicePair(c, firstId, secondId) {
  assert.notEqual(firstId, secondId, 'Second browser must be a distinct actual device')
  const list = await api(c, 'devices'); assert.equal(list.status, 200)
  const active = list.json.devices.filter(row=>row.revokedAt == null)
  assert.ok(active.some(row=>(row.deviceId ?? row.id)===firstId))
  assert.ok(active.some(row=>(row.deviceId ?? row.id)===secondId))
  const revoked = []
  for (const row of active) {
    const id = row.deviceId ?? row.id
    if (id === firstId || id === secondId) continue
    assert.match(id, /^[a-f0-9]{64}$/)
    const reply = await api(c, `devices/${id}/revoke`, { method:'POST' })
    assert.equal(reply.status, 200); revoked.push(id)
  }
  const after = await api(c, 'devices'); assert.equal(after.status, 200)
  assert.deepEqual(after.json.devices.filter(row=>row.revokedAt == null).map(row=>row.deviceId ?? row.id).sort(), [firstId, secondId].sort())
  await c.receipt('explicit-device-setup', { firstId, secondId, revokedExtraDeviceIds:revoked })
}
export async function W16(c) {
  requireValue(c.ownerClaimed, 'W03 owner prerequisite missing'); await owner(c); await account(c)
  const firstId = await deviceId(c.browser)
  const second = await c.newBrowser('other-device'), first = c.browser
  c.browser = second; const previous = c.identity; c.identity = null
  try { await navigate(c); await owner(c) } finally { c.browser = first; c.identity = previous }
  const secondId = await deviceId(second)
  await retainDevicePair(c, firstId, secondId)
  await account(c); await text(c, '登录方式'); await text(c, '密码'); await text(c, '登录设备')
  await c.shots('account-devices', true)
  const secondToken = await session({ ...c, browser: second })
  assert.ok(typeof secondToken === 'string' && secondToken.length > 0)
  c.secrets.push(secondToken)
  const candidates = `[...document.querySelectorAll('section[aria-labelledby=settings-auth-devices] .ln-settings-row')].filter(e=>!e.textContent.includes('本机') && e.querySelector('button:not(:disabled)')?.textContent==='撤销登录')`
  assert.equal(await first.evaluate(`${candidates}.length`), 1, 'Exactly the correlated second device must be revocable')
  await first.click(`${candidates}[0].querySelector('button')`)
  await click(c, '确认', 'document.querySelector("[role=alertdialog]")')
  await statusEvidence(c, 'revoked-device', (await api(c, 'capabilities', { token: secondToken })).status, 401)
}
export async function W17(c) {
  if(c.aDisabled) {
    await owner(c); await account(c)
    const row = `[...document.querySelectorAll('section[aria-label=用户] article')].find(e=>e.textContent.includes(${quoted(c.aAccount)}))`
    await c.browser.click(button('启用', `(${row})`)); await click(c, '确认', 'document.querySelector("[role=alertdialog]")')
    await c.receipt('explicit-setup', { action:'admin re-enabled member A after W15 solely for W17 recovery test' })
    c.aDisabled=false
  }
  await room(c)
  const before = await c.browser.evaluate('document.querySelector(".ln-transcript").innerText')
  try {
    await c.browser.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 })
    await c.browser.wait('document.querySelector(".web-live-bar")', 20000)
    await c.shots('offline', false, false)
  } finally { await c.browser.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }) }
  await c.browser.wait('!document.querySelector(".web-live-bar")', 30000)
  assert.equal(await c.browser.evaluate('document.querySelector(".ln-transcript").innerText'), before)
  await c.shots('recovered')
}
export async function W18(c) {
  requireValue(c.ownerClaimed, 'W03 owner prerequisite missing')
  if (c.options.auth?.mailSink?.origin) {
    if (c.identity) await logout(c)
    await navigate(c)
    const forgot = `[...document.querySelectorAll('.web-login a, .web-login button')].find(e => /忘记密码/.test(e.textContent || ''))`
    if (await c.browser.evaluate(`!!(${forgot})`)) {
      await c.browser.click(forgot)
      await c.browser.wait(`!!(document.querySelector('.web-login input[type=email]') || document.querySelector('#web-login-account'))`)
      const emailInput = (await c.browser.evaluate('!!document.querySelector(".web-login input[type=email]")')) ? '.web-login input[type=email]' : '#web-login-account'
      await fill(c, emailInput, `${c.aAccount}@fixture.test`)
      await c.browser.click(`document.querySelector('.web-login form button[type=submit]') || [...document.querySelectorAll('.web-login button')].find(e => /提交|发送|确定|重置/.test(e.textContent || ''))`)
      await c.browser.wait(`!!document.querySelector('.web-login [role=alert], .web-login [role=status]') || (document.querySelector('.web-login')?.innerText || '').includes('邮件')`, 15000)
      await navigate(c)
    }
  }
  await inspectA(c)
  const sectionId = await c.browser.evaluate('document.querySelector("#settings-admin-global-audit") ? "settings-admin-global-audit" : "settings-admin-audit"')
  const audit = requireValue(await c.browser.evaluate(`document.querySelector("#${sectionId}")?.closest("section")?.innerText`), 'Audit UI missing')
  await c.shots('audit')
  const categories = ['claim','invite','disable','export','selfExport','share','passwordRecovery']
  const defaults = { claim:'owner.claimed', invite:'invite.created', disable:'user.status', export:'admin.export', selfExport:'member.export', share:'share.create', passwordRecovery:'password.reset' }
  const required = categories.map(category => c.options.auditActions?.[category] ?? defaults[category])
  assert.ok(required.every(value=>typeof value==='string' && value.length>0) && new Set(required).size===7, 'All seven distinct audit categories required')
  const missing = required.filter(action => !audit.includes(action))
  await c.receipt('audit-categories', { required, missing })
  assert.deepEqual(missing, [], 'Required audit categories absent; no synthetic audit rows permitted')
  const headings = await c.browser.evaluate(`[...document.querySelectorAll("section[aria-labelledby=${sectionId}] .ln-settings-row-description")].map(e=>e.textContent)`)
  requireValue(c.options.auditTimePattern, 'Supply auditTimePattern matching rendered timestamps for ordering proof')
  const stamps = headings.map(value=>new RegExp(c.options.auditTimePattern).exec(value)?.[1]).map(value=>Date.parse(value))
  assert.ok(stamps.length > 1 && stamps.every(Number.isFinite), 'Audit timestamps must be visible and parseable')
  const ascending = stamps.every((v,i)=>i===0 || v>=stamps[i-1]), descending = stamps.every((v,i)=>i===0 || v<=stamps[i-1])
  assert.ok(ascending || descending, 'Audit rows must be time-ordered')
  await c.receipt('audit-order', { rows: stamps.length, direction: ascending ? 'ascending' : 'descending' })
}

export const casesW = { W01, W02, W03, W04, W05, W06, W07, W08, W09, W10, W11, W12, W13, W14, W15, W16, W17, W18 }
