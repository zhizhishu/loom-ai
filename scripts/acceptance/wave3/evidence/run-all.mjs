import { spawn } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { readFile, readdir, mkdir, copyFile, lstat } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { recordTerminal } from './terminal.mjs'
import { generateManifest, prepareOutput, writeEvidenceFile, SECRET_MARKERS } from './manifest.mjs'
import { casesS } from './cases-s.mjs'
import { casesW } from './cases-w.mjs'
import { startCloudFixture } from './cloud-fixture.mjs'

const notImplemented = async () => { throw Object.assign(Error('Named case hook: not implemented'), { unsupported: true }) }
export async function X01(){await notImplemented()} export async function X02(){await notImplemented()} export async function X03(){await notImplemented()} export async function X04(){await notImplemented()}
export async function A01(){await notImplemented()} export async function A02(){await notImplemented()} export async function A03(){await notImplemented()} export async function A04(){await notImplemented()} export async function A04b(){await notImplemented()} export async function A04c(){await notImplemented()} export async function A05(){await notImplemented()} export async function A06(){await notImplemented()} export async function A07(){await notImplemented()} export async function A08(){await notImplemented()} export async function A09(){await notImplemented()} export async function A10(){await notImplemented()} export async function A11(){await notImplemented()} export async function A12(){await notImplemented()} export async function A13(){await notImplemented()} export async function A14(){await notImplemented()} export async function A15(){await notImplemented()}
export async function M01(){await notImplemented()} export async function M02(){await notImplemented()} export async function M03(){await notImplemented()} export async function M04(){await notImplemented()} export async function M05(){await notImplemented()} export async function M06(){await notImplemented()} export async function M07(){await notImplemented()} export async function M08(){await notImplemented()} export async function M09(){await notImplemented()} export async function M10(){await notImplemented()} export async function M11(){await notImplemented()} export async function M12(){await notImplemented()}
export async function L01(){await notImplemented()} export async function L02(){await notImplemented()} export async function L03(){await notImplemented()} export async function L04(){await notImplemented()} export async function L05(){await notImplemented()} export async function L06(){await notImplemented()} export async function L07(){await notImplemented()} export async function L08(){await notImplemented()} export async function L09(){await notImplemented()} export async function L10(){await notImplemented()} export async function L11(){await notImplemented()} export async function L12(){await notImplemented()} export async function L13(){await notImplemented()}
export async function C01(){await notImplemented()} export async function C02(){await notImplemented()} export async function C03(){await notImplemented()} export async function C04(){await notImplemented()} export async function C05(){await notImplemented()} export async function C06(){await notImplemented()} export async function C07(){await notImplemented()} export async function C08(){await notImplemented()} export async function C09(){await notImplemented()} export async function C10(){await notImplemented()} export async function C11(){await notImplemented()} export async function C12(){await notImplemented()}
export async function U01(){await notImplemented()} export async function U02(){await notImplemented()} export async function U03(){await notImplemented()} export async function U04(){await notImplemented()}
export async function R01(){await notImplemented()} export async function R02(){await notImplemented()} export async function R03(){await notImplemented()} export async function R04(){await notImplemented()} export async function R05(){await notImplemented()} export async function R06(){await notImplemented()} export async function R07(){await notImplemented()} export async function R08(){await notImplemented()} export async function R09(){await notImplemented()} export async function R10(){await notImplemented()} export async function R11(){await notImplemented()} export async function R12(){await notImplemented()}
export async function G01(){await notImplemented()}
export const hooks = { X01,X02,X03,X04,A01,A02,A03,A04,A04b,A04c,A05,A06,A07,A08,A09,A10,A11,A12,A13,A14,A15,M01,M02,M03,M04,M05,M06,M07,M08,M09,M10,M11,M12,L01,L02,L03,L04,L05,L06,L07,L08,L09,L10,L11,L12,L13,C01,C02,C03,C04,C05,C06,C07,C08,C09,C10,C11,C12,U01,U02,U03,U04,R01,R02,R03,R04,R05,R06,R07,R08,R09,R10,R11,R12,G01 }
export const registry = { ...casesS, ...casesW, ...hooks }
export function selectCases(selection = 'S,W') {
  const ids = new Set(['S01'])
  for (const value of selection.split(',').map(s=>s.trim()).filter(Boolean)) {
    const matches = registry[value] ? [value] : /^[SWXAMLCURG]$/.test(value) ? Object.keys(registry).filter(k=>k.startsWith(value)) : []
    if (!matches.length) throw Error('Unknown case selection')
    for (const id of matches) ids.add(id)
  }
  return ['S01', ...[...ids].filter(id=>id!=='S01')]
}
export function parseArgs(args) {
  const values = {}, allowed = ['out','cases','config','expected-commit','host','ui','browser','pdf','image','large-file','w09-before','colab-id','computer']
  for (let i=0;i<args.length;i+=2) {
    const key = args[i]?.replace(/^--/,'')
    if (!args[i]?.startsWith('--') || !allowed.includes(key) || !args[i+1] || args[i+1].startsWith('--') || key in values) throw Error('Invalid CLI arguments')
    values[key] = args[i+1]
  }
  if (!values.out) throw Error('--out is required')
  return values
}
// Captures remain in memory until sanitized; raw command output is never a receipt.
export async function execute(command, args, { cwd, input, env = process.env } = {}) {
  return new Promise(resolveResult => {
    let stdout = '', size = 0, overflow = false
    const child = spawn(command, args, { cwd, env, stdio: ['pipe','pipe','pipe'], shell: false })
    const timer = setTimeout(()=>child.kill('SIGKILL'), 120000)
    child.stdout.on('data', chunk=>{ size+=chunk.length; if(size>32*1024*1024){overflow=true;child.kill('SIGKILL')} else stdout+=chunk })
    child.stderr.resume(); child.stdin.on('error',()=>{}); child.stdin.end(input)
    child.on('error',()=>{clearTimeout(timer);resolveResult({code:null,stdout:''})})
    child.on('close',code=>{clearTimeout(timer);resolveResult({code:overflow?null:code,stdout:overflow?'':stdout})})
  })
}
const blocked = message => Object.assign(Error(message), { blocked: true })
const relativeFile = (out, path) => relative(out,path).replaceAll('\\','/')
const htmlEscape = text => text.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))
export function transcriptPages(transcript) {
  // 120 display columns / 38 lines fit a 1440x900 capture at 14px/18px.
  // Wrap before rendering, including wide Unicode and tabs: no clipped log tail.
  const lines = []
  for (const original of transcript.replace(/\r\n?/g, '\n').split('\n')) {
    let line = '', width = 0
    for (const char of original) {
      const value = char === '\t' ? ' '.repeat(8 - width % 8) : char
      for (const point of value) {
        const size = point.codePointAt(0) > 127 ? 2 : 1
        if (width + size > 120) { lines.push(line); line = ''; width = 0 }
        line += point; width += size
      }
    }
    lines.push(line)
  }
  const pages = []
  for (let i = 0; i < lines.length; i += 38) pages.push(lines.slice(i, i + 38).join('\n'))
  return pages
}
export async function configureLocale(browser) {
  await browser.send('Emulation.setLocaleOverride', { locale: 'zh-CN' })
  const source = "Object.defineProperty(navigator,'language',{configurable:true,get:()=> 'zh-CN'});Object.defineProperty(navigator,'languages',{configurable:true,get:()=> ['zh-CN','zh']});"
  await browser.send('Page.addScriptToEvaluateOnNewDocument', { source })
  await browser.evaluate(source)
}
export async function run(options, dependencies = {}) {
  const cwd = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..'), out = resolve(options.out)
  if (out === cwd) throw Error('Output must not be checkout root')
  // A fresh empty directory cannot overwrite source. Its location is caller-owned
  // (pure tests deliberately allocate beneath their own evidence directory).
  await prepareOutput(out)
  if ((await readdir(out)).length) throw Error('Use a fresh empty evidence directory')
  const selected = selectCases(options.cases), results = [], browsers = []
  let s01Captured = false
  let fixture, mainBrowser, recording = false, setupFailure = false
  const c = { options, cwd, out, commit: null, caseId: 'S01', files: [], secrets: [],
    aAccount: 'acceptance-a', aPassword: randomUUID(), bPassword: randomUUID(),
    identity: null, browser: null, fixture: null,
    exec: (command,args,opts={})=>(dependencies.execute ?? execute)(command,args,{cwd,...opts}) }
  c.secrets.push(c.aPassword,c.bPassword)
  if(options.colabId)c.secrets.push(options.colabId)
  const add = path => { const name = relativeFile(out,path); if(!c.files.includes(name)) c.files.push(name); return path }
  c.receipt = async (name,data) => {
    const text = JSON.stringify(data,null,2)+'\n'
    if ([...SECRET_MARKERS,...c.secrets].some(secret=>text.includes(secret))) throw Error('Unsafe receipt refused')
    const path=join(out,'receipts',`${c.caseId}_${name}.json`);await writeEvidenceFile(path,text,true);add(path)
  }
  c.terminalCommand = async (command,args,suffix,{allowNonzero=false,...extra}={}) => {
    if(command==='git' && args[0]!=='-C') throw Error('Git requires explicit -C')
    c.terminalCounter=(c.terminalCounter ?? 0)+1
    const result = await (dependencies.recordTerminal ?? recordTerminal)({out,caseId:`${c.caseId}-${suffix}-${c.terminalCounter}`,command,args,cwd, sensitiveValues:c.secrets,...extra})
    if(result.castPath)add(result.castPath);if(result.logPath)add(result.logPath)
    await c.receipt(`exit-${suffix}-${c.terminalCounter}`, {exitCode:result.exitCode,evidenceStatus:result.evidenceStatus})
    if(result.evidenceStatus!=='pass')throw blocked('Terminal recorder missing or evidence invalid')
    if(!allowNonzero && result.exitCode!==0)throw Error('Recorded command failed')
    return result
  }
  c.currentTerminalLogs = ()=>c.files.filter(f=>f.endsWith('.log')).map(f=>join(out,f))
  c.terminalStatus = async (name,status,wanted)=>c.terminalCommand(process.execPath,['-e',`console.log('HTTP status ${status}; expected ${wanted}')`],name.toUpperCase())
  c.terminalHash = async path=>c.terminalCommand('sha256sum',[path],'DOWNLOAD-SHA')
  c.newBrowser = async name => {
    if(!options.browser)throw blocked('Supply --browser Chromium executable')
    const {createBrowser} = dependencies.createBrowser ? dependencies : await import('./browser.mjs')
    // Browser owns and removes its automatic profile; no orphan out/repo for S-only.
    const browser=await createBrowser({out,executable:options.browser,
      maskSelectors:['section[aria-label="邀请"] .ln-review-card pre','.ln-review-card a[href*="invite"]']})
    browsers.push(browser)
    await configureLocale(browser) // Before any product navigation or Chinese mask/selector.
    browser.downloadObservation = { source: null, url: null }
    if(typeof browser.on!=='function'){await browser.close();throw blocked('Browser Network event subscription required')}
    browser.on('Network.requestWillBeSent', ({request})=>{
      const url=new URL(request.url)
      if(url.pathname==='/api/v1/downloads' && request.postData) {
        try {browser.downloadObservation.source=JSON.parse(request.postData)}catch{}
      }
      if(/^\/api\/v1\/downloads\/[a-f0-9]{64}$/.test(url.pathname))browser.downloadObservation.url=url.pathname
    })
    return browser
  }
  c.shots = async (description,mobile=false) => {
    add(await c.browser.screenshot({caseId:c.caseId,description,viewport:'desktop'}))
    if(mobile)add(await c.browser.screenshot({caseId:c.caseId,description,viewport:'mobile'}))
  }
  c.terminalScreenshot = async (logs,description) => {
    if(!mainBrowser){mainBrowser=await c.newBrowser('main');c.browser=mainBrowser}
    const transcript=(await Promise.all(logs.map(p=>readFile(p,'utf8')))).join('\n')
    if([...SECRET_MARKERS,...c.secrets].some(s=>transcript.includes(s)))throw Error('Unsafe transcript refused')
    const pages = transcriptPages(transcript)
    await c.browser.send('Page.navigate',{url:'about:blank'})
    const frameId = (await c.browser.send('Page.getFrameTree')).frameTree.frame.id
    for (const [index, page] of pages.entries()) {
      await c.browser.send('Page.setDocumentContent', { frameId,
        html:`<!doctype html><meta charset=utf-8><title>Explicit terminal evidence</title><style>body{margin:24px}h1{font:20px/28px sans-serif;margin:0 0 20px}pre{font:14px/18px monospace;white-space:pre;margin:0}</style><h1>${c.caseId} — TERMINAL TRANSCRIPT (not product UI) · ${index + 1}/${pages.length}</h1><pre>${htmlEscape(page)}</pre>` })
      await c.shots(`${description}-page-${String(index + 1).padStart(3, '0')}`)
    }
  }
  c.importBefore=async path=>{
    const bytes=await readFile(path)
    if(bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw Error('W09 before must be genuine PNG')
    if(!options.w09BeforeCommit || !/^[a-f0-9]{40,64}$/.test(options.w09BeforeCommit))throw blocked('W09 before commit provenance missing')
    await mkdir(join(out,'screens'),{recursive:true});const target=join(out,'screens','W09_before_desktop.png');await copyFile(path,target);add(target)
    await c.receipt('before-provenance',{commit:options.w09BeforeCommit,sha256:createHash('sha256').update(bytes).digest('hex'),imported:true})
  }
  const finishRecording = async()=>{
    if(!recording)return
    recording=false
    try {
      const evidence=await mainBrowser.stopRecording();const files=[evidence.videoPath,evidence.chaptersPath].map(p=>relativeFile(out,p))
      for(const result of results.filter(r=>/^W(0[1-9]|1[0-5])$/.test(r.caseId)))result.files.push(...files)
      const labels=(await readFile(evidence.chaptersPath,'utf8')).split('\n')
      const complete=Array.from({length:15},(_,i)=>`W${String(i+1).padStart(2,'0')}`).every(id=>labels.some(line=>line.endsWith(' '+id)))
      if(!complete)results.push({caseId:'W-RECORDING',status:'fail',summary:'Continuous flow incomplete: required chapters missing',files,simulated:true})
    } catch {results.push({caseId:'W-RECORDING',status:'fail',summary:'Continuous recording failed; no fabricated replacement',files:[],simulated:true})}
  }
  try {
    for(const id of selected){
      if(id==='W16')await finishRecording()
      c.caseId=id;c.files=[];c.terminalCounter=0
      let status='pass',summary='Actual assertions completed; supervisor review required'
      try {
        if(id.startsWith('W')){
          if(!s01Captured)throw blocked('S01 first screenshot unavailable; W capture forbidden')
          if(!fixture && !setupFailure){
            try {fixture=await (dependencies.startCloudFixture ?? startCloudFixture)({out,binary:options.host,uiDirectory:options.ui});c.fixture=fixture;c.secrets.push(...[fixture.claimCode,fixture.legacyToken].filter(Boolean));if(!mainBrowser)mainBrowser=await c.newBrowser('main');c.browser=mainBrowser}
            catch {setupFailure=true;throw blocked('Packaged Linux Host/UI/browser setup unavailable')}
          }
          if(!fixture || !mainBrowser)throw blocked('W fixture unavailable')
          if(id==='W01' && selected.includes('W15')){
            await mainBrowser.send('Page.navigate',{url:fixture.origin+'/'})
            await mainBrowser.startRecording({name:'W_full-flow',caseId:id});recording=true
            await new Promise(resolve=>setTimeout(resolve,3300))
          }
          await mainBrowser.setCaseLabel(id)
        }
        await registry[id](c)
      }catch(error){
        status=error.unsupported?'unsupported':error.blocked?'unrun':'fail'
        // Assertion/CDP errors can contain entered credentials or raw page text.
        const missingLegacyUi = error.code === 'W02_LEGACY_UI_MISSING'
        summary=missingLegacyUi?'Missing product UI: legacy administrator-token login entry absent; real API 404 is not a UI error':error.unsupported?'Named case hook: not implemented':error.blocked?'Blocked: missing prerequisite or evidence capability (see README/input contract)':'Actual operation/assertion failed; raw error suppressed'
        if(status==='fail' && id.startsWith('W') && c.browser){try{await c.shots('actual-failure', ['W01','W03','W06','W07','W08','W09','W16'].includes(id))}catch{}}
        await c.receipt('outcome',{status,reason:missingLegacyUi?'missing-product-ui-legacy-token-login':error.blocked?String(error.message).replace(/[^a-zA-Z0-9 .,_:;()>=/-]/g,''):status==='fail'?'operation-or-assertion-failed':'not-implemented'})
      }
      if(id==='S01')s01Captured=c.files.some(f=>f.startsWith('screens/S01_'))
      results.push({caseId:id,status,summary,files:[...c.files],simulated:id.startsWith('W')})
    }
  } finally {
    await finishRecording()
    let clean=true
    for(const browser of browsers.reverse())try{await browser.close()}catch{clean=false}
    try{await fixture?.close()}catch{clean=false}
    if(!clean)throw Error('Cleanup incomplete; manifest/publication refused')
  }
  // Never manifest profiles/Host state, including after partial startup failures.
  if(await lstat(join(out,'repo')).catch(()=>null))throw Error('Fixture root remains; manifest refused')
  if((await readdir(out)).some(name=>name.startsWith('.browser-')))throw Error('Browser state remains; manifest refused')
  const head=await c.exec('git',['-C',cwd,'rev-parse','HEAD'])
  if(!/^[a-f0-9]{40,64}$/.test(head.stdout.trim()))throw Error('Commit provenance unavailable')
  if(c.commit && c.commit!==head.stdout.trim())throw Error('Checkout HEAD changed during capture')
  c.commit=head.stdout.trim()
  const finalStatus=await c.exec('git',['-C',cwd,'status','--short'])
  if(finalStatus.code!==0 || finalStatus.stdout.trim())results.push({caseId:'FRESHNESS',status:'fail',summary:'Final checkout not proven clean',files:[]})
  const grep=await c.exec('git',['-C',cwd,'grep','-n','sk'+'-octopus-'])
  await writeEvidenceFile(join(out,'receipts','git-secret-scan.txt'),JSON.stringify({status:grep.code===1?'pass':'fail',exitCode:grep.code,matchCount:grep.code===1?0:grep.stdout.split('\n').filter(Boolean).length,commit:c.commit})+'\n')
  return (dependencies.generateManifest ?? generateManifest)({out,commit:c.commit,computer:options.computer ?? 'loom-a',results})
}
export async function main(args=process.argv.slice(2)){
  const cli=parseArgs(args), config=cli.config?JSON.parse(await readFile(resolve(cli.config),'utf8')):{}
  const options={...config,out:cli.out,cases:cli.cases ?? config.cases ?? 'S,W'}
  for(const [key,value]of Object.entries(cli))if(!['config','out','cases'].includes(key))options[key.replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]=value
  const result=await run(options);process.exitCode=result.exitCode
  console.log(JSON.stringify({evidenceStatus:result.evidenceStatus,exitCode:result.exitCode}))
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(()=>{console.error('Evidence runner failed; raw diagnostics suppressed. Inspect sanitized receipts.');process.exitCode=1})
