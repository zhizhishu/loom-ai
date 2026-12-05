import test from 'node:test'
import assert from 'node:assert/strict'
import { parseArgs, selectCases, registry, hooks, run, orderSegment, transcriptPages, configureLocale, REAL_MODEL_CASES, ledger } from './run-all.mjs'
import { casesM, orderMSegment } from './cases-m.mjs'
import { casesL } from './cases-l.mjs'
import { generateManifest } from './manifest.mjs'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

test('CLI requires out, validates flags and keeps user-controlled output', () => {
  assert.throws(()=>parseArgs([]))
  assert.throws(()=>parseArgs(['--out','x','--unknown','y']))
  assert.throws(()=>parseArgs(['--out','x','--out','y']))
  assert.deepEqual(parseArgs(['--out','chosen','--cases','S,W']), {out:'chosen',cases:'S,W'})
  assert.deepEqual(parseArgs(['--out','chosen','--u02-before-dir','/captures/before']),
    {out:'chosen','u02-before-dir':'/captures/before'})
})
test('S01 first, all real segment functions selectable, no duplicates, R/C wired', () => {
  const ids=selectCases('W,S,W01')
  assert.equal(ids[0],'S01')
  assert.equal(ids.length,23)
  assert.equal(new Set(ids).size,ids.length)
  for(const id of ids)assert.equal(typeof registry[id],'function')
  assert.throws(()=>selectCases('W99'))
  assert.deepEqual(selectCases('W18'),['S01','W18'])
  // Every segment is wired to its real named module, not interrupted-worker stubs.
  assert.equal(registry.M01, casesM.M01); assert.equal(registry.L13, casesL.L13)
  assert.equal(typeof registry.R01,'function');assert.equal(typeof registry.C04,'function')
  assert.equal(registry.R01.name,'R01');assert.equal(registry.C04.name,'C04')
  assert.deepEqual(selectCases('R01,C12'),['S01','R01','C12'])
  assert.throws(()=>selectCases('M99'))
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
test('canonical A04b/c survive runner receipts, manifest and INDEX without uppercasing; unrun, not unsupported',async()=>{
  const out=await mkdtemp(fileURLToPath(new URL('./.pure-test-',import.meta.url))),commit='b'.repeat(40)
  try {
    await run({out,cases:'A04b,A04c',expectedCommit:commit},{
      execute:async(_command,args)=>({code:args.includes('grep')?1:0,stdout:args.includes('rev-parse')?commit:''}),
      recordTerminal:async()=>({exitCode:null,evidenceStatus:'fail',castPath:null,logPath:null}),
      generateManifest
    })
    const manifest=JSON.parse(await readFile(join(out,'manifest.json'),'utf8'))
    assert.deepEqual(manifest.results.map(r=>r.caseId),['A04b','A04c','S01'])
    assert.equal(manifest.results.find(r=>r.caseId==='A04b').status,'unrun')
    const index=await readFile(join(out,'INDEX.html'),'utf8')
    assert.ok(index.includes('A04b') && index.includes('A04c'));assert.ok(!index.includes('A04B'))
    const outcome=JSON.parse(await readFile(join(out,'receipts','A04b_outcome.json'),'utf8'))
    assert.equal(outcome.status,'unrun');assert.notEqual(outcome.reason,'not-implemented')
  }finally{await rm(out,{recursive:true,force:true})}
})
test('hooks: 86 named functions; Linux 109 plus iOS 9 ledger; empty context blocks', async () => {
  assert.equal(Object.keys(hooks).length,86)
  assert.deepEqual(ledger,{linux:109,ios:9,total:118})
  assert.deepEqual(selectCases('U2'),['S01','U20','U21'])
  assert.deepEqual(selectCases('U'),['S01','U01','U02','U03','U04'])
  assert.deepEqual(selectCases('V'),['S01','V01','V02','V03','V04','V05','V06','V07','V08','V09'])
  for(const [id,fn]of Object.entries(hooks))assert.equal(fn.name,id)
  // One representative per segment with an EMPTY context: the missing-prerequisite path
  // must block. No hook may reach the network from a bare call.
  for(const fn of [hooks.G01,hooks.R01,hooks.C01,hooks.X01,hooks.A01,hooks.U01]) {
    await assert.rejects(fn({options:{}}),error=>error?.blocked===true || error instanceof TypeError)
  }
  for(const [id,fn]of Object.entries(hooks).filter(([id])=>/^[ML]/.test(id))) {
    await assert.rejects(fn({options:{}}),error=>error?.blocked===true && error.message!=='unfinished-ML-worker-interrupted')
  }
  for(const id of ['M01','M02','M03','M04','M05','M06','M07','M09','M10','L10'])assert.ok(REAL_MODEL_CASES.has(id))
})
test('R01 without topology config reports unrun end-to-end; no fabricated evidence', async()=>{
  const out=await mkdtemp(fileURLToPath(new URL('./.pure-test-',import.meta.url))),commit='c'.repeat(40)
  try {
    const result=await run({out,cases:'R01',expectedCommit:commit},{
      execute:async(_command,args)=>({code:args.includes('grep')?1:0,stdout:args.includes('rev-parse')?commit:''}),
      recordTerminal:async({caseId,args})=>{
        const dir=join(out,'terminal');await mkdir(dir,{recursive:true})
        const logPath=join(dir,caseId+'.log'),castPath=join(dir,caseId+'.cast')
        await writeFile(logPath,args.includes('rev-parse')?commit+'\n':'');await writeFile(castPath,'fake terminal test double\n')
        return {exitCode:0,evidenceStatus:'pass',logPath,castPath}
      },
      createBrowser:async()=>{
        const opened={closed:false}
        return {evaluate:async()=>{},on:()=>()=>{},send:async method=>method==='Page.getFrameTree'?{frameTree:{frame:{id:'fake'}}}:{},
          screenshot:async({caseId,description})=>{const dir=join(out,'screens');await mkdir(dir,{recursive:true});const path=join(dir,`${caseId}_${description}_desktop.png`);await writeFile(path,'fake screenshot test double');return path},
          close:async()=>{opened.closed=true}}
      },
      generateManifest
    })
    assert.equal(result.exitCode,1)
    const manifest=JSON.parse(await readFile(join(out,'manifest.json'),'utf8'))
    const r01=manifest.results.find(r=>r.caseId==='R01')
    assert.equal(r01.status,'unrun');assert.equal(r01.simulated,false)
    const outcome=JSON.parse(await readFile(join(out,'receipts','R01_outcome.json'),'utf8'))
    assert.equal(outcome.status,'unrun')
  }finally{await rm(out,{recursive:true,force:true})}
})
test('M ordering puts the required one-take chapters first without moving the outer segments', () => {
  assert.deepEqual(orderMSegment(['S01','W01',...Object.keys(casesM),'L01']),
    ['S01','W01','M01','M02','M05','M06','M07','M03','M04','M08','M09','M10','M11','M12','L01'])
})

test('orderSegment replaces only the C block in place; incomplete windows are untouched', () => {
  const full=['S01','C01','C02','C03','C04','C05','C06','C07','C08','C09','C10','C11','C12']
  assert.deepEqual(orderSegment(full),
    ['S01','C01','C02','C03','C04','C06','C07','C08','C09','C05','C10','C11','C12'])
  assert.deepEqual(orderSegment(['S01','C05','W01']), ['S01','C05','W01'])
  assert.deepEqual(orderSegment(['S01','C04','C09','W01']), ['S01','C04','C09','W01'])
  assert.deepEqual(orderSegment(['S01','C05','W01','C04','C06','C07','C08','C09']),
    ['S01','C04','C06','C07','C08','C09','C05','W01'])
})
