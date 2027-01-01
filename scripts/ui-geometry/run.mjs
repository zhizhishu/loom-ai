import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { launchAcceptanceBrowser } from '../lib/host-web-browser.mjs'
import { measure } from './measure.mjs'
import { checkLiveFixture } from './live-reload.mjs'
import { measureOnboarding } from './onboarding.mjs'
import { checkControls } from './engine-desktop.mjs'
import { captureGallery } from './workbench-gallery.mjs'

const root = resolve(import.meta.dirname, '../..'), args = process.argv.slice(2)
const assertions = { G1:'CJK wrapping (L4)', G2:'clipping / frame width (L4)', G5:'cold overlays (L1,L4)', G6:'mobile overflow / targets (L3,L4)', G7:'navigation-order computed styles (L2)' }
const liveScene = '1440x900-default-day-cold'
assertions.G8 = 'live stream failures preserve reads and chat; same-tab reload preserves conversation rows'
assertions.G9 = 'sidebar checklist expands in flow and keeps navigation and dismissal reachable'
assertions.G10 = 'single engine, contextual permissions, fullscreen, zoom and remote pointer mapping'
const controlScenes = [[1440,900], [390,844]]
const stages = ['chat','profile','history','inspector','review','back','mcp','settings','devices']
const scenes = []
for (const [width,height] of [[1440,900],[1024,768],[820,1180],[390,844],[360,740]])
  for (const panel of ['default','min']) for (const theme of ['day','night']) for (const order of ['cold','warm'])
    scenes.push({ id: [width+'x'+height,panel,theme,order].join('-'), width, height, panel, theme, order })

const onboardingScenes = [
  ...scenes.filter(s => [390,360].includes(s.width) && s.panel === 'default' && s.order === 'cold'),
  {id:'667x375-landscape', width:667, height:375, theme:'day'},
  {id:'768x1024-tablet', width:768, height:1024, theme:'night'}
]

if (args.some(a => !['--list','--capture','--gallery'].includes(a))) throw Error('Usage: node scripts/ui-geometry/run.mjs [--list | --capture] [--gallery]')
if (args.includes('--list')) console.log(JSON.stringify({ assertions, stages, oneOffStages: { G8: liveScene, G9: onboardingScenes.map(s => s.id), G10: controlScenes }, scenes }, null, 2))
else await run()

async function run() {
  const out = join(root,'_artifacts/ui-geometry',new Date().toISOString().replace(/:/g,'-'))
  await mkdir(out,{recursive:true})
  const baseline = JSON.parse(await readFile(new URL('./baseline.json',import.meta.url),'utf8'))
  if (!Array.isArray(baseline) || !baseline.every(k => typeof k === 'string') || new Set(baseline).size !== baseline.length) throw Error('Invalid geometry baseline')
  const report = { assertions, scenes: [], onboarding: [], controls: [], gallery: [], errors: [], newFailures: [], staleBaseline: [] }
  const known = new Set(baseline), found = new Set(), cold = new Map()
  let server, browser, profile
  try {
    // --list does not even resolve Vite. Preview only serves the already-built production fixture.
    const { preview } = await import('vite')
    server = await preview({configFile:join(import.meta.dirname,'vite.config.mjs'),preview:{host:'127.0.0.1',port:0,open:false},logLevel:'error'})
    const origin = 'http://127.0.0.1:' + server.httpServer.address().port
    profile = await mkdtemp(join(out,'chrome-'))
    browser = await launchAcceptanceBrowser({ executable: process.env.CHROME_PATH || 'google-chrome', args:[
      '--headless=new','--disable-dev-shm-usage','--no-first-run','--disable-background-networking',
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), '--user-data-dir='+profile,'--remote-debugging-port=0','about:blank'
    ],startupBudgetMs:30000 })
    await browser.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]})
    const sel = s => 'document.querySelector(' + JSON.stringify(s) + ')'
    const wait = s => browser.wait(sel(s)+'?.getBoundingClientRect().width > 0')
    const click = async s => { await wait(s); await browser.click(sel(s)) }
    const shortcut = async (key, code, number) => {
      const p = {modifiers:2,key,code,windowsVirtualKeyCode:number}
      await browser.send('Input.dispatchKeyEvent',{type:'keyDown',...p}); await browser.send('Input.dispatchKeyEvent',{type:'keyUp',...p})
    }
    const visible = s => browser.evaluate(sel(s)+'?.getBoundingClientRect().width > 0')
    const openSidebar = async () => {
      if (await visible('.ln-sidebar')) return
      if (await visible('.ln-chat-sidebar-toggle')) await click('.ln-chat-sidebar-toggle')
      else await shortcut('b','KeyB',66)
      await wait('.ln-sidebar')
    }
    const closeDrawer = async () => {
      if (!await visible('.ln-sidebar') || await visible('.ln-conversation')) return
      await shortcut('b','KeyB',66)
      await wait('.ln-conversation')
    }
    const settings = async () => {
      const trigger = '[data-testid="sidebar-settings-trigger"]'
      if (await visible(trigger) && !await visible('.ln-inspector')) await click(trigger)
      else await shortcut(',', 'Comma',188)
      await wait('#notification-push-bark-server')
    }
    const settle = async row => {
      const timedOut = await browser.evaluate(`(async () => {
        await document.fonts.ready
        let timer
        const expired = await Promise.race([
          Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))).then(() => false),
          new Promise(r => { timer = setTimeout(() => r(true), 1500) })
        ])
        clearTimeout(timer)
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        return expired
      })()`)
      if (timedOut) row.animationsTimedOut = true
    }
    const capture = async (row, stage) => {
      await settle(row)
      await browser.capture(join(out,row.id+'-'+stage+'.png'))
    }
    for (const s of scenes) {
      const row = { ...s, phases:{} }; report.scenes.push(row)
      const pair = s.id.slice(0,s.id.lastIndexOf('-'))
      let stage = 'startup'
      try {
        browser.errors.length = 0
        await browser.send('Emulation.setDeviceMetricsOverride',{width:s.width,height:s.height,deviceScaleFactor:1,mobile:s.width<=520})
        const url = origin+'/?'+new URLSearchParams({theme:s.theme,panel:s.panel,order:s.order,id:s.id})
        await browser.send('Page.navigate',{url})
        await browser.wait('location.href === '+JSON.stringify(url)+' && typeof window.geometryProbe === "function"')
        await wait('[data-message-id="answer"] .ln-thinking-toggle')
        if (s.order === 'warm') {
          stage = 'warm-settings'; await settings()
          await wait('.ln-frame[inert] .ln-conversation')
          await click('[data-testid="settings-close"]')
          await browser.wait('!' + sel('.ln-settings-surface') + ' && !!' + sel('.ln-frame:not([inert]) .ln-conversation'))
          await openSidebar()
          const apps = '[data-testid="workspace-apps-toggle"]'
          if (await visible(apps)) {
            await click(apps)
            await click('.ln-rail [data-icon="home"]')
            await browser.wait('!' + sel('.ln-rail') + ' && document.activeElement === ' + sel(apps))
          }
          await closeDrawer()
          await wait('.ln-conversation')
        }
        async function record(p) {
          stage = p; await settle(row)
          const result = await browser.evaluate('('+measure.toString()+')('+JSON.stringify(p)+','+s.width+')')
          if (browser.errors.length) throw Error(browser.errors.join('\n'))
          const key = pair+'/'+p
          if (s.order === 'cold') cold.set(key,result.styles)
          else {
            const expected = cold.get(key)
            if (!expected) throw Error('No cold witness for '+key)
            for (const target of new Set([...Object.keys(expected),...Object.keys(result.styles)])) {
              if (JSON.stringify(expected[target]) !== JSON.stringify(result.styles[target]))
                result.failures.push({rule:'G7',target,actual:{cold:expected[target],warm:result.styles[target]}})
            }
          }
          for (const f of result.failures) {
            f.key = s.id+'/'+p+'/'+f.rule+'/'+f.target
            found.add(f.key)
          }
          row.phases[p] = result
          if (args.includes('--capture') || result.failures.length) await capture(row,p)
        }
        stage='chat'
        await browser.evaluate(sel('[data-message-id="answer"] .ln-thinking-toggle')+'.scrollIntoView({block:"center",behavior:"instant"})')
        if (await browser.evaluate('!!' + sel('.ln-inspector'))) throw Error('Chat must not open the inspector by default')
        await record('chat')
        stage='profile'; await openSidebar()
        await click('[data-testid="sidebar-account-trigger"]'); await wait('.ln-profile-menu'); await record('profile')
        stage='history'; await click('[data-testid="sidebar-history-trigger"]')
        await wait('.ln-dialog-results [data-run-id="run"]'); await record('history')
        await click('.ln-dialog [aria-label="关闭"]'); await browser.wait('!'+sel('.ln-dialog-results'))
        stage='inspector'
        if (await visible('.ln-sidebar-work')) await click('.ln-sidebar-work')
        else if (!await visible('.ln-inspector')) {
          await closeDrawer()
          await click('.ln-chat-work-toggle')
        }
        await wait('.ln-inspector')
        const action = '.ln-inspector-header-actions .ln-text-action'
        await browser.evaluate('window.geometryPending(false)')
        await browser.wait(sel(action)+'?.textContent.includes("通行证 · 1")')
        await record('inspector')
        stage='review'; await browser.evaluate('window.geometryPending(true)')
        await browser.wait(sel(action)+'?.textContent.includes("待审核")')
        await click(action)
        await wait('.ln-review-grants summary'); await click('.ln-review-grants summary'); await record('review')
        stage='back'; await browser.evaluate('window.geometryProbe("back")'); await wait('[data-testid=surface-dialog-back]'); await record('back')
        await click('[data-testid=surface-dialog-back]'); await browser.wait('!'+sel('.ln-page-dialog'))
        stage='mcp'; await browser.evaluate('window.geometryProbe("mcp")')
        await click('[data-mcp-detail]:has(.ln-mcp-probe) > summary')
        await click('.ln-mcp-probe button')
        await wait('.ln-mcp-probe [role=status] > span'); await record('mcp')
        stage='settings'; await browser.evaluate('window.geometryProbe(null)'); await wait('.ln-frame')
        await settings(); await record('settings')
        if (args.includes('--capture')) {
          await browser.evaluate(sel('#notification-push-bark-server')+'.scrollIntoView({block:"center",behavior:"instant"})')
          await capture(row,'settings-push')
        }
        stage = 'devices'
        if (await browser.evaluate(sel('.ln-settings-panel')+'?.hidden')) await click('.ln-settings-toggle')
        const button = (selector,label) => '[...document.querySelectorAll('+JSON.stringify(selector)+')].find(e=>e.textContent.trim()==='+JSON.stringify(label)+')'
        await browser.click(button('.ln-settings-item','账户'))
        await wait('.ln-account-tabs [role=tab]')
        await browser.click(button('.ln-account-tabs [role=tab]','登录设备'))
        await click('.ln-login-fold')
        // An expanded trigger can precede the visible rows during the fold's transition.
        await browser.wait(`(() => {
          const card = document.querySelector('#settings-auth-devices, [aria-labelledby="settings-auth-devices"]')
          const other = card?.querySelector('.ln-collapse[data-open=true]:not([inert])')
          const local = card?.querySelector('.ln-settings-rows > .ln-settings-row .ln-settings-row-title')
          const remote = other?.querySelector('.ln-settings-row-title')
          return other?.querySelector('.ln-login-check input') && [local,remote].every(e =>
            e?.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && e.getBoundingClientRect().width > 0)
        })()`)
        await record('devices')
        if (s.id === liveScene) {
          stage = 'G8'; row.phases.G8 = await checkLiveFixture(browser, origin)
        }
      } catch (err) {
        const error = String(err?.stack ?? err)
        report.errors.push({scene:s.id,stage,error}); console.error(s.id+' / '+stage+': '+error.slice(0,350))
        await capture(row,stage+'-error').catch(()=>{})
      }
    }
    // Navigate separately after the matrix so the open guide cannot affect its 40 scenes or G8.
    for (const {id,width,height,theme} of onboardingScenes) {
      const row = {id,width,height,theme}; report.onboarding.push(row)
      try {
        browser.errors.length = 0
        await browser.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:true})
        const url = origin+'/g9?theme='+theme+'&id='+id
        await browser.send('Page.navigate',{url})
        await browser.wait('location.href === '+JSON.stringify(url)+' && !!document.querySelector(\'[data-message-id="answer"] .ln-thinking-toggle\')')
        await openSidebar()
        await wait('.ln-sidebar .ln-setup-toggle')
        await settle(row)
        const inspectGuide = expanded => browser.evaluate('('+measureOnboarding.toString()+')('+[width,height,JSON.stringify(theme),expanded].join(',')+')')
        Object.assign(row, await inspectGuide(false))
        await browser.capture(join(out,id+'-G9.png'))
        await click('.ln-setup-toggle')
        await browser.wait('!!document.querySelector(".ln-setup-checklist ol")')
        await settle(row)
        const expanded = await inspectGuide(true)
        row.expanded = expanded.observations
        row.failures.push(...expanded.failures.map(f => ({...f,target:'expanded-'+f.target})))
        for (const f of row.failures) {
          f.key = id+'/G9/'+f.target
          found.add(f.key)
        }
        if (browser.errors.length) throw Error(browser.errors.join('\n'))
        await browser.capture(join(out,id+'-G9-expanded.png'))
        await closeDrawer()
        await wait('.ln-composer textarea')
        if (await visible('.ln-setup-checklist')) throw Error('G9: checklist leaked out of the closed drawer')
      } catch (err) {
        const error = String(err?.stack ?? err)
        report.errors.push({scene:id,stage:'G9',error}); console.error(id+' / G9: '+error.slice(0,350))
        await browser.capture(join(out,id+'-G9-error.png')).catch(()=>{})
      }
    }
    for (const [width,height] of controlScenes) {
      browser.errors.length = 0
      try { report.controls.push(await checkControls(browser, origin, out, width, height)) }
      catch (err) {
        const error = String(err?.stack ?? err)
        report.errors.push({scene:width+'x'+height,stage:'G10',error}); console.error('G10: '+error.slice(0,350))
        await browser.capture(join(out,width+'-G10-error.png')).catch(()=>{})
      }
    }
    if (args.includes('--gallery') || args.includes('--capture')) {
      try { report.gallery = await captureGallery(browser, origin, out) }
      catch (err) {
        const error = (err?.nextShot ? 'Before ' + err.nextShot + ': ' : '') + String(err?.stack ?? err?.message ?? err)
        if (Array.isArray(err?.gallery)) report.gallery = err.gallery
        report.errors.push({ scene:'gallery', stage:'gallery', error }); console.error('gallery: '+error.slice(0,350))
      }
    }
  } catch (err) { report.errors.push({ stage:'launch', error:String(err?.stack ?? err) }) }
  finally {
    try { await browser?.close() } finally {
      try { if (server) await new Promise(done=>server.httpServer.close(done)) }
      finally { if (profile) await rm(profile,{recursive:true,force:true,maxRetries:3}) }
    }
    report.newFailures = [...found].filter(k=>!known.has(k)).sort()
    // Missing coverage is a hard error, not evidence that old defects were fixed.
    if (!report.errors.length) report.staleBaseline = [...known].filter(k=>!found.has(k)).sort()
    await writeFile(join(out,'report.json'),JSON.stringify(report,null,2)+'\n')
    console.log(out+': '+report.scenes.length+' scenes; '+report.errors.length+' fixture errors, '+report.newFailures.length+' new, '+report.staleBaseline.length+' stale')
    if (report.errors.length || report.newFailures.length || report.staleBaseline.length) process.exitCode = 1
  }
}
