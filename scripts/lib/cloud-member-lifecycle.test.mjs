// Linux: ROVAI_HOST_BIN=/pkg/loom-host ROVAI_WEB_UI=/pkg/web node --test scripts/lib/cloud-member-lifecycle.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchHost, within } from './host-test-client.mjs'
import { coreDataDirectoryArguments, removeEphemeralRuntimeCampFilesRoot } from './runtime-camp-files-root.mjs'

test('packaged Host: owner grants and revokes camp membership, then deletes the logged-in member', { timeout: 180_000 }, async () => {
  assert.equal(process.platform, 'linux', 'requires the Linux package')
  assert.ok(process.env.ROVAI_HOST_BIN && process.env.ROVAI_WEB_UI, 'set ROVAI_HOST_BIN and ROVAI_WEB_UI to the packaged assets')
  const binary = await realpath(process.env.ROVAI_HOST_BIN)
  const uiDirectory = await realpath(process.env.ROVAI_WEB_UI)
  const index = await readFile(join(uiDirectory, 'index.html'), 'utf8')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'loom-member-lifecycle-')))
  const home = join(root, 'home'), data = join(root, 'core')
  let host, stage = 'fixture setup'
  try {
    for (const dir of [data, home]) await mkdir(dir, { mode: 0o700 })
    host = launchHost(binary, [...coreDataDirectoryArguments(data, {homeDirectory:home}),
      '--skill-library-root',join(data,'skills'),'--mcp-config-path',join(data,'mcp.json')], {
      cwd:root, env:{HOME:home,PATH:'/usr/bin:/bin',TMPDIR:root}, requestTimeoutMs:60_000
    })
    stage = 'Host readiness'
    await within(host.ready, 90_000, stage)
    const web = await host.request('host.web.start', {listen:'127.0.0.1:0',uiDirectory})
    const url = new URL(web.origin)
    assert.ok(url.hostname === '127.0.0.1' && url.protocol === 'http:')
    const origin=url.origin
    const api = async (route, status, {method='GET', token, body}={}) => {
      const r = await fetch(origin+'/api/v1/'+route, {method,redirect:'error',signal:AbortSignal.timeout(15000),headers:{
        Origin:origin, ...(token?{Authorization:`Bearer ${token}`} : {}), ...(body?{'Content-Type':'application/json'}:{})
      }, ...(body?{body:JSON.stringify(body)}:{})})
      if (r.status !== status) throw new Error(`unexpected HTTP status ${r.status}, wanted ${status}`)
      return r.json()
    }
    const login = async key => {
      const {token} = await api('login',200,{method:'POST',body:{administratorToken:key,protocolVersion:5}})
      assert.ok(typeof token === 'string' && token.length>0)
      return token
    }
    const rpc = (token, operation, params, status=200) => api('request',status,{method:'POST',token,body:{operation,params}})
    stage='packaged web index'
    const page=await fetch(origin+'/',{redirect:'error',signal:AbortSignal.timeout(15000)})
    assert.ok(page.status === 200 && page.headers.get('content-type') === 'text/html; charset=utf-8')
    // The Host substitutes only its public presentation kind in the package entry.
    // Pipe-host fixtures may have desktop channels; headless hosts use server.
    const served = await page.text()
    assert.ok(['desktop','server'].some(kind => served === index.replaceAll('__ROVAI_HOST_KIND__', kind)))
    stage='owner login'; const owner=await login(web.administratorToken)
    stage='select seeded camp agent'; const agents=await host.request('members.list')
    const agent=agents[0]?.agentId; assert.ok(typeof agent==='string')
    stage='create cloud member'; const userId='fixture-member'
    const account=await api('cloud/users',201,{method:'POST',token:owner,body:{userId,displayName:'Fixture member'}})
    assert.ok(account.ok && account.user?.id===userId && typeof account.token==='string' && account.token.length>0)
    stage='member login'; const member=await login(account.token)
    stage='owner creates camp over authenticated Web'; const created=await rpc(owner,'threads.create',{commandId:randomUUID(),name:'Visibility smoke',workspace:null,memberAgentIds:[agent],defaultLeadAgentId:agent,collaborationMode:'peer'})
    const campId=created.result?.payload?.threadId
    assert.ok(!created.error && created.result?.status==='applied' && typeof campId==='string')
    const path='cloud/camp-members/'+encodeURIComponent(campId)
    const open = status => rpc(member,'threads.open',{threadId:campId,traceId:randomUUID()},status)
    stage='member cannot open private camp'; assert.ok((await open(404)).error?.code==='resource_not_found')
    stage='owner grants camp'; const add=await api('cloud/camp-members',200,{method:'POST',token:owner,body:{campId,userId}})
    assert.ok(add.ok && add.memberUserIds.includes(userId))
    stage='same session sees roster and opens camp'; assert.ok((await api(path,200,{token:member})).memberUserIds.includes(userId))
    const opened=await open(200); assert.ok(!opened.error && opened.result)
    stage='owner removes grant'; const removed=await api(path+'/'+userId,200,{method:'DELETE',token:owner})
    assert.ok(removed.ok && !removed.memberUserIds.includes(userId))
    stage='same session loses camp visibility'; assert.ok((await open(404)).error?.code==='resource_not_found')
    assert.ok((await api(path,404,{token:member})).error?.code==='resource_not_found')
    stage='member session still valid before deletion'; await api('capabilities',200,{token:member})
    stage='owner deletes member'; const deleted=await api('cloud/users/'+userId,200,{method:'DELETE',token:owner})
    assert.ok(deleted.ok && deleted.sessionsRemoved>=1)
    stage='existing member session rejected'; assert.ok((await api('capabilities',401,{token:member})).error?.code==='session_required')
  } catch (e) {
    // Never include Host stderr, RPC envelopes, response payloads, or credentials in TAP.
    const http=/^unexpected HTTP status \d{3}, wanted \d{3}$/.test(e?.message) ? `: ${e.message}` : ''
    throw new Error(`cloud member lifecycle failed at ${stage}${http}`)
  } finally {
    await host?.close()
    await removeEphemeralRuntimeCampFilesRoot(data,{homeDirectory:home})
    await rm(root,{recursive:true,force:true})
  }
})
