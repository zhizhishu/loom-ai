import test from 'node:test'
import assert from 'node:assert/strict'
import { parseArgs, selectCases, registry, hooks, run, transcriptPages, configureLocale } from './run-all.mjs'
import { generateManifest } from './manifest.mjs'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

test('CLI requires out, validates flags and keeps user-controlled output', () => {
  assert.throws(()=>parseArgs([]))
  assert.throws(()=>parseArgs(['--out','x','--unknown','y']))
  assert.throws(()=>parseArgs(['--out','x','--out','y']))
  assert.deepEqual(parseArgs(['--out','chosen','--cases','S,W']), {out:'chosen',cases:'S,W'})
})
test('S01 first, all real S/W case functions selectable and no duplicates', () => {
  const ids=selectCases('W,S,W01')
  assert.equal(ids[0],'S01')
  assert.equal(ids.length,23)
  assert.equal(new Set(ids).size,ids.length)
  for(const id of ids)assert.equal(typeof registry[id],'function')
  assert.throws(()=>selectCases('W99'))
  assert.deepEqual(selectCases('W18'),['S01','W18'])
})
test('S-only runner uses owned automatic profile and closes before manifest (fake dependencies only)', async () => {
  const out=await mkdtemp(fileURLToPath(new URL('./.pure-test-',import.meta.url)))
  const commit='a'.repeat(40), events=[]
  try {
    const result=await run({out,cases:'S01',expectedCommit:commit,browser:'fake'}, {
      execute:async (_command,args)=>({code:args.includes('grep')?1:0,stdout:args.includes('rev-parse')?commit:args.includes('show')?'1':''}),
      recordTerminal:async ({caseId,args})=>{
        const dir=join(out,'terminal');await mkdir(dir,{recursive:true})
        const logPath=join(dir,caseId+'.log'),castPath=join(dir,caseId+'.cast')
        await writeFile(logPath,args.includes('rev-parse')?commit+'\n':'');await writeFile(castPath,'fake terminal test double\n')
        return {exitCode:0,evidenceStatus:'pass',logPath,castPath}
      },
      createBrowser:async options=>{
        assert.equal(options.profileDirectory,undefined)
        return {evaluate:async()=>{},on:()=>()=>{},send:async method=>method==='Page.getFrameTree'?{frameTree:{frame:{id:'fake'}}}:{},screenshot:async({caseId,description})=>{
          const dir=join(out,'screens');await mkdir(dir,{recursive:true});const path=join(dir,`${caseId}_${description}_desktop.png`);await writeFile(path,'fake screenshot test double');return path
        },close:async()=>events.push('close')}
      },
      generateManifest:async ({results})=>{events.push('manifest');assert.equal(results[0].status,'pass');return {exitCode:0}}
    })
    assert.equal(result.exitCode,0);assert.deepEqual(events,['close','manifest'])
  }finally{await rm(out,{recursive:true,force:true})}
})

test('locale applies CDP override and navigator init before navigation', async()=>{
  const calls=[]
  await configureLocale({send:async(method,params)=>calls.push({method,params}),evaluate:async source=>calls.push({source})})
  assert.equal(calls[0].method,'Emulation.setLocaleOverride');assert.equal(calls[0].params.locale,'zh-CN')
  assert.equal(calls[1].method,'Page.addScriptToEvaluateOnNewDocument')
  const navigator={language:'en-US',languages:['en-US']}
  Function('navigator',calls[1].params.source)(navigator)
  assert.equal(navigator.language,'zh-CN');assert.deepEqual(navigator.languages,['zh-CN','zh'])
  assert.equal(calls[2].source,calls[1].params.source)
})
test('terminal pagination preserves long logs and wraps wide lines within fixed pages',()=>{
  const rows=Array.from({length:100},(_,i)=>`actual line ${i}`)
  const pages=transcriptPages(rows.join('\n'))
  assert.equal(pages.length,3);assert.deepEqual(pages.flatMap(page=>page.split('\n')),rows)
  assert.ok(pages.every(page=>page.split('\n').length<=38))
  const wide='测'.repeat(121)+'z'.repeat(250)
  const wrapped=transcriptPages(wide).join('\n').split('\n')
  assert.equal(wrapped.join(''),wide)
  assert.ok(wrapped.every(line=>[...line].reduce((n,c)=>n+(c.codePointAt(0)>127?2:1),0)<=120))
})
test('canonical A04b/c survive runner receipts, manifest and INDEX without uppercasing',async()=>{
  const out=await mkdtemp(fileURLToPath(new URL('./.pure-test-',import.meta.url))),commit='b'.repeat(40)
  try {
    await run({out,cases:'A04b,A04c',expectedCommit:commit},{
      execute:async(_command,args)=>({code:args.includes('grep')?1:0,stdout:args.includes('rev-parse')?commit:''}),
      recordTerminal:async()=>({exitCode:null,evidenceStatus:'fail',castPath:null,logPath:null}),
      generateManifest
    })
    const manifest=JSON.parse(await readFile(join(out,'manifest.json'),'utf8'))
    assert.deepEqual(manifest.results.map(r=>r.caseId),['A04b','A04c','S01'])
    assert.equal(manifest.results.find(r=>r.caseId==='A04b').status,'unsupported')
    const index=await readFile(join(out,'INDEX.html'),'utf8')
    assert.ok(index.includes('A04b') && index.includes('A04c'));assert.ok(!index.includes('A04B'))
    assert.equal(JSON.parse(await readFile(join(out,'receipts','A04b_outcome.json'),'utf8')).reason,'not-implemented')
  }finally{await rm(out,{recursive:true,force:true})}
})

test('unsupported segments have explicit named non-passing per-case hooks', async () => {
  // Acceptance inventory: X4 + A17 (A04b/c) + M12 + L13 + C12 + U4 + R12 + G1.
  assert.equal(Object.keys(hooks).length,75)
  for(const [id,fn]of Object.entries(hooks)) {
    assert.equal(fn.name,id)
    await assert.rejects(fn(),error=>error.unsupported===true)
  }
})
