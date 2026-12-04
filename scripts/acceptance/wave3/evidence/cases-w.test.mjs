import test from 'node:test'
import assert from 'node:assert/strict'
import { casesW, W02, W06, W09, W13, W14, W15, retainDevicePair, disableMemberA } from './cases-w.mjs'
import { mkdtemp, mkdir, writeFile, rm, open } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { BUSINESS_TABLES } from './export-inspection.mjs'

test('all eighteen W cases are named implementations',()=>{
  assert.equal(Object.keys(casesW).length,18)
  for(const [id,fn] of Object.entries(casesW))assert.equal(fn.name,id)
})
test('missing business prerequisites block, never pass or call the browser',async()=>{
  for(const fn of [W06,W13,W14,W15])await assert.rejects(fn({options:{}}),error=>error.blocked===true)
})
test('W02 preserves actual 404 and reports missing UI explicitly (fake fetch only)',async()=>{
  const saved=globalThis.fetch,shots=[],receipts=[]
  globalThis.fetch=async()=>({status:404,headers:{get:()=>null},arrayBuffer:async()=>new ArrayBuffer(0)})
  try {
    await assert.rejects(W02({fixture:{origin:'http://fixture.invalid',legacyToken:'fixture-token'},secrets:[],
      browser:{evaluate:async expression=>expression.includes('administrator-token')?false:true},
      receipt:async(name,value)=>receipts.push({name,value}),terminalStatus:async()=>{},shots:async name=>shots.push(name)
    }),error=>error.code==='W02_LEGACY_UI_MISSING')
    assert.equal(receipts[0].value.status,404)
    assert.deepEqual(shots,['legacy-entry-missing-unchanged-login'])
  }finally{globalThis.fetch=saved}
})
test('W02 submits the real legacy form when present; no synthetic page error',async()=>{
  const saved=globalThis.fetch,actions=[]
  globalThis.fetch=async()=>({status:404,headers:{get:()=>null},arrayBuffer:async()=>new ArrayBuffer(0)})
  try {
    await W02({fixture:{origin:'http://fixture.invalid',legacyToken:'fixture-token'},secrets:[],
      browser:{evaluate:async expression=>{actions.push(expression);return expression.includes('web-authenticated-shell')?false:true},click:async expression=>actions.push(expression),wait:async expression=>actions.push(expression)},
      receipt:async()=>{},terminalStatus:async()=>{},shots:async name=>actions.push(name)})
    assert.ok(actions.some(value=>value.includes('closest("form").querySelector')))
    assert.equal(actions.at(-1),'legacy-ui-rejected')
  }finally{globalThis.fetch=saved}
})
test('W15 expands business details before checking title and taking screenshot',async()=>{
  const actions=[]
  await W15({aDisabled:true,identity:'owner',aAccount:'acceptance-a',fixture:{origin:'http://fixture.invalid'},browser:{
    navigate:async()=>{},evaluate:async expression=>{actions.push(expression);return false},wait:async expression=>actions.push(expression),click:async()=>{}
  },shots:async name=>actions.push(name)})
  const expanded=actions.findIndex(value=>value.includes('e.open=true'))
  const title=actions.findIndex(value=>value.includes('验收房间 A'))
  assert.ok(expanded>=0 && title>expanded);assert.equal(actions.at(-1),'disabled-data-retained')
})
test('W14 supplementary screenshot belongs to the actual admin context after confirmation',async()=>{
  const actions=[],admin={navigate:async()=>{},evaluate:async()=>false,wait:async()=>{},click:async expression=>actions.push(expression)}
  const c={identity:'owner',aAccount:'acceptance-a',fixture:{origin:'http://fixture.invalid'},browser:admin,shots:async name=>{assert.equal(c.browser,admin);actions.push(name)}}
  await disableMemberA(c)
  assert.equal(c.aDisabled,true);assert.equal(actions.at(-1),'supplement-admin-disabled-member')
  assert.ok(actions.some(value=>value.includes('确认')))
})
test('W16 revokes only extra actual owner devices and retains exact first/second pair',async()=>{
  const saved=globalThis.fetch,first='1'.repeat(64),second='2'.repeat(64),extra='3'.repeat(64),revoked=[],receipts=[]
  globalThis.fetch=async url=>{
    if(url.endsWith('/revoke'))revoked.push(url.split('/').at(-2))
    const json={devices:[first,second,extra].map(deviceId=>({deviceId,revokedAt:revoked.includes(deviceId)?1:null}))}
    return {status:200,headers:{get:()=>null},arrayBuffer:async()=>Buffer.from(JSON.stringify(json))}
  }
  try {
    await retainDevicePair({fixture:{origin:'http://fixture.invalid'},secrets:[],browser:{evaluate:async()=>'fixture-session'},receipt:async(_name,data)=>receipts.push(data)},first,second)
    assert.deepEqual(revoked,[extra]);assert.equal(receipts[0].secondId,second)
  }finally{globalThis.fetch=saved}
})

test('W13 validates production gzip JSON instead of rejecting it as non-ZIP', async t => {
  const root = await mkdtemp(fileURLToPath(new URL('./.pure-test-', import.meta.url)))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'downloads'))
  const raw = JSON.stringify({ files:[{path:'camp-files/a'},{path:'attachments/1/a'}], sqlite:{tables:BUSINESS_TABLES.map(table=>({table,rows:table==='camp'?[{title:'验收房间 A'}]:[]}))} })
  const receipts = [], commands = []
  await W13({ options:{}, aRegistered:true, aAccount:'acceptance-a', identity:'owner', secrets:[], fixture:{origin:'http://fixture.invalid',root},
    browser:{navigate:async()=>{},wait:async()=>{},send:async()=>{},evaluate:async()=>false,click:async expression=>{
      if(expression.includes('a[download]'))await writeFile(join(root,'downloads','a.export.json.gz'),gzipSync(raw))
    }}, shots:async()=>{}, receipt:async(name,data)=>receipts.push({name,data}),
    terminalCommand:async(...args)=>commands.push(args),exec:async command=>({code:0,stdout:command==='gunzip'?raw:'true'}) })
  assert.equal(receipts.at(-1).data.format,'gzip');assert.equal(receipts.at(-1).data.tableCount,9)
  assert.ok(commands.some(([command,args])=>command==='gzip' && args[0]==='-t'))
  assert.equal(commands.some(([command])=>command==='unzip'),false)
})

test('W09 requires real room before attempting paste',async()=>{
  await assert.rejects(W09({options:{}}),error=>error.blocked===true)
})

// --- W14 regression harness -------------------------------------------------
// A complete fake of W14's browser/fixture surface. The only real I/O is a sparse
// 200 MiB fixture file plus the download directory, so nothing allocates 200 MiB.
const W14_TOKEN = 'f'.repeat(64)
const fetchStub = (events, status = 401) => {
  const saved = globalThis.fetch
  globalThis.fetch = async url => {
    events.push({ kind: 'api', url: String(url) })
    return { status, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) }
  }
  return () => { globalThis.fetch = saved }
}

async function fakeW14(t, options = {}) {
  const root = await mkdtemp(fileURLToPath(new URL('./.pure-test-', import.meta.url)))
  t.after(() => rm(root, { recursive: true, force: true }))
  const largeFile = join(root, 'large-acceptance.bin')
  const handle = await open(largeFile, 'w')
  await handle.truncate(200 * 1024 * 1024 + 1) // sparse: no 200 MiB in memory
  await handle.close()
  const events = [], state = { partial: null }
  let downloadDir = null, member = null
  const browser = label => {
    let navigated = false
    const touched = method => {
      // The administrator must be a real page, never a fresh about:blank tab.
      if (label !== 'member' && !navigated) throw Error(`${label} ${method} before navigate`)
    }
    return ({
    label, downloadObservation: { source: null, url: null },
    navigate: async suffix => { navigated = true; events.push({ kind: 'navigate', label, suffix: suffix ?? '' }) },
    evaluate: async expression => { events.push({ kind: 'evaluate', label, expression }); return expression.includes('indexedDB') ? 'b'.repeat(64) : false },
    wait: async (expression, timeout) => {
      touched('wait')
      events.push({ kind: 'wait', label, expression, timeout })
      if (label === 'member' && expression.includes('.web-login')) {
        if (options.onLoginPage) await options.onLoginPage(state, downloadDir)
        else await rm(state.partial, { force: true }) // the real browser drops a cancelled .crdownload
      }
      return true
    },
    click: async expression => {
      touched('click')
      events.push({ kind: 'click', label, expression })
      if (expression.includes('.ln-file-card')) {
        state.partial = join(downloadDir, 'large-acceptance.bin.crdownload')
        await writeFile(state.partial, Buffer.alloc(4096, 1))
        member.downloadObservation.url = '/api/v1/downloads/' + W14_TOKEN
      }
    },
    send: async (method, params) => {
      events.push({ kind: 'send', label, method })
      if (method === 'Browser.setDownloadBehavior') downloadDir = params.downloadPath
      if (method === 'Network.emulateNetworkConditions' && params.downloadThroughput > 0 && options.cdpThrottle === 'unsupported') throw Error('Network.emulateNetworkConditions unsupported')
      return {}
    },
    setFiles: async (selector, files) => { events.push({ kind: 'setFiles', label, selector }) }
    })
  }
  member = browser('member')
  const c = {
    aRegistered: true, aAccount: 'acceptance-a', aPassword: 'fixture-password', roomCreated: true,
    identity: 'a', secrets: [], options: { largeFile }, browser: member,
    fixture: { origin: 'http://fixture.invalid', root, provider: { select: () => {} },
      ...(options.shaper === false ? {} : { setServerToClientBps: bps => events.push({ kind: 'bps', bps }) }) },
    newBrowser: async name => { events.push({ kind: 'newBrowser', name }); return browser(name) },
    shots: async name => { events.push({ kind: 'shots', label: c.browser.label, name }) },
    receipt: async (name, data) => {
      // writeEvidenceFile(..., true) is exclusive: a reused receipt name is EEXIST.
      if (events.some(event => event.kind === 'receipt' && event.name === name)) throw Error(`EEXIST: ${name}`)
      events.push({ kind: 'receipt', name, data })
    },
    terminalStatus: async (name, status, wanted) => { events.push({ kind: 'terminalStatus', name, status, wanted }) },
    terminalCommand: async () => {}
  }
  return { c, events, state }
}

const stages = events => events.filter(event => event.kind === 'receipt' && event.name.startsWith('w14-stage-'))
const lastStage = events => stages(events).at(-1)?.data.stage

async function runW14(t, options) {
  const harness = await fakeW14(t, options)
  const restore = fetchStub(harness.events)
  try { await W14(harness.c) }
  finally { restore() }
  return harness
}

test('W14 signs the administrator in before the ticket and re-checks the old ticket before the login wait',async t=>{
  const { c, events } = await runW14(t)
  const index = predicate => events.findIndex(predicate)
  const adminStart = index(e => e.kind === 'newBrowser' && e.name === 'disable-admin')
  const adminLogin = index(e => e.kind === 'click' && e.label === 'disable-admin' && e.expression.includes('使用 GitHub 登录'))
  const shaper = index(e => e.kind === 'bps' && e.bps > 0)
  const download = index(e => e.kind === 'click' && e.label === 'member' && e.expression.includes('.ln-file-card'))
  const oldTicket = index(e => e.kind === 'api' && e.url.includes('/downloads/'))
  const loginWait = index(e => e.kind === 'wait' && e.label === 'member' && e.expression.includes('.web-login'))
  const shot = index(e => e.kind === 'shots' && e.name === 'disabled-download-interrupted')
  assert.ok(adminStart >= 0 && adminStart < adminLogin, 'administrator browser must exist before its sign-in')
  const adminNavigate = index(e => e.kind === 'navigate' && e.label === 'disable-admin')
  assert.ok(adminNavigate >= 0 && adminNavigate < adminLogin, 'administrator must navigate to the app before any click or wait')
  assert.ok(adminLogin < shaper && shaper < download, 'administrator must already be signed in when the ticket is issued and the shaper starts')
  assert.ok(download < oldTicket && oldTicket < loginWait && loginWait < shot, 'old ticket must be re-requested before the login wait and the screenshot')
  const names = stages(events).map(event => event.name)
  assert.ok(names.length >= 5 && new Set(names).size === names.length, 'every stage receipt needs its own exclusive name')
  for (const name of names) assert.match(name, /^w14-stage-[a-z0-9-]+$/)
  assert.equal(c.aDisabled, true)
})

test('W14 accepts only a removed partial with nothing completed',async t=>{
  const { c, events } = await runW14(t, { onLoginPage: async state => { await rm(state.partial, { force: true }) } })
  const receipt = events.find(e => e.kind === 'receipt' && e.name === 'download-interruption')
  assert.equal(receipt.data.partialRemoved, true); assert.equal(receipt.data.completed, false)
  assert.equal(receipt.data.throttle, 'shaper+cdp'); assert.equal(lastStage(events), 'audit-recorded')
  assert.equal(c.secrets.length > 0, true)
})

test('W14 polls while the cancelled partial disappears asynchronously',async t=>{
  let removedAt = -1, harness
  harness = await fakeW14(t, { onLoginPage: (state) => {
    // Removal lands after the login wait already returned, so only a real poll can see it.
    setTimeout(() => { removedAt = harness.events.length; harness.events.push({ kind: 'partial-removed' }); rm(state.partial, { force: true }).catch(() => {}) }, 250)
  } })
  const restore = fetchStub(harness.events)
  try { await W14(harness.c) } finally { restore() }
  const events = harness.events
  const loginWait = events.findIndex(e => e.kind === 'wait' && e.label === 'member' && e.expression.includes('.web-login'))
  assert.ok(loginWait >= 0 && removedAt > loginWait, 'partial removal must happen only after the login wait')
  assert.equal(events.find(e => e.kind === 'receipt' && e.name === 'download-interruption').data.partialRemoved, true)
  assert.equal(lastStage(events), 'audit-recorded')
})

test('W14 rejects a non-401 old ticket without relaxing the contract',async t=>{
  const harness = await fakeW14(t)
  const restore = fetchStub(harness.events, 410)
  try { await assert.rejects(W14(harness.c), /Unexpected HTTP status/) }
  finally { restore() }
  assert.equal(harness.events.filter(e => e.kind === 'receipt' && e.name === 'old-ticket').at(-1).data.expectedStatus, 401)
  assert.equal(harness.events.some(e => e.kind === 'wait' && e.label === 'member' && e.expression.includes('.web-login')), false)
})

test('W14 fails when the revoked download still completes',async t=>{
  const harness = await fakeW14(t, { onLoginPage: async (state, dir) => {
    await rm(state.partial, { force: true })
    await writeFile(join(dir, 'large-acceptance.bin'), Buffer.alloc(8, 2))
  } })
  const restore = fetchStub(harness.events)
  try { await assert.rejects(W14(harness.c), /Revoked download must not complete/) }
  finally { restore() }
})

test('W14 fails when the partial download is still present after disable',async t=>{
  const harness = await fakeW14(t, { onLoginPage: async () => {} })
  const restore = fetchStub(harness.events), realNow = Date.now
  let clock = realNow()
  Date.now = () => (clock += 60_000)
  try { await assert.rejects(W14(harness.c), /Browser still downloading after disable/) }
  finally { Date.now = realNow; restore() }
})

test('W14 tolerates a CDP throttle failure only while the shaper throttles',async t=>{
  const shaperOnly = await runW14(t, { cdpThrottle: 'unsupported' })
  assert.equal(shaperOnly.events.find(e => e.kind === 'receipt' && e.name === 'download-interruption').data.throttle, 'shaper-only')
  const harness = await fakeW14(t, { cdpThrottle: 'unsupported', shaper: false })
  const restore = fetchStub(harness.events)
  try { await assert.rejects(W14(harness.c), error => error.blocked === true) }
  finally { restore() }
})
