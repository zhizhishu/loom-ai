import test from 'node:test'
import assert from 'node:assert/strict'
import { casesW, W02, W06, W09, W13, W14, W15, retainDevicePair, disableMemberA } from './cases-w.mjs'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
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
