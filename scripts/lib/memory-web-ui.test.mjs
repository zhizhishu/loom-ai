import assert from 'node:assert/strict'
import test from 'node:test'
import { cp, mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchHost, within } from './host-test-client.mjs'
import { launchAcceptanceBrowser } from './host-web-browser.mjs'
import { coreDataDirectoryArguments, removeEphemeralRuntimeCampFilesRoot } from './runtime-camp-files-root.mjs'

test('phone Memory uses production Web navigation and real Host writes', { timeout: 90_000 }, async () => {
  const repository = resolve(import.meta.dirname, '../..')
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'rovai-memory-web-')))
  const dataDir = join(fixture, 'core'), output = process.env.ROVAI_MEMORY_WEB_OUTPUT ?? join(fixture, 'evidence')
  await mkdir(output, { recursive: true })
  console.log(JSON.stringify({ dataDir, skillLibraryRoot: join(dataDir,'skills'), mcpConfigPath: join(dataDir,'mcp.json'), runtime: false }))
  const host = launchHost(process.env.ROVAI_HOST_BIN ?? join(repository,'target/debug',process.platform==='win32'?'loom-host.exe':'loom-host'), [...coreDataDirectoryArguments(dataDir),'--skill-library-root',join(dataDir,'skills'),'--mcp-config-path',join(dataDir,'mcp.json')], { cwd: repository })
  let b
  try {
    await within(host.ready)
    const uiDirectory = join(fixture,'web')
    await cp(process.env.ROVAI_WEB_UI ?? join(repository,'out/web'),uiDirectory,{recursive:true})
    const service = await host.request('host.web.start',{listen:'127.0.0.1:0',uiDirectory})
    b = await launchAcceptanceBrowser({ executable: process.env.ROVAI_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args:['--headless=new',`--user-data-dir=${join(fixture,'chrome')}`,'--no-first-run','--disable-background-networking','--remote-debugging-port=0',...(process.platform==='linux'?['--no-sandbox']:[]),'about:blank'] })
    await b.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
    await b.send('Emulation.setTouchEmulationEnabled',{enabled:true})
    const click = selector => b.click(`document.querySelector(${JSON.stringify(selector)})`)
    const button = async label => { const target=`[...document.querySelectorAll('button')].find(e=>e.getClientRects().length && e.textContent.trim()===${JSON.stringify(label)})`; await b.wait(`Boolean(${target}) && !(${target}).disabled`); await b.click(target) }
    const fill = async (selector,value) => { await click(selector); await b.evaluate(`document.querySelector(${JSON.stringify(selector)}).select()`); await b.send('Input.insertText',{text:value}) }
    await b.send('Page.navigate',{url:service.origin})
    await b.wait('!!document.querySelector("#administrator-token")')
    await fill('#administrator-token',service.administratorToken); await click('.web-login button[type=submit]')
    await b.wait('!!document.querySelector(".ln-app")')
    // 现行 Web 用 `?section=` 深链打开设置页；旧主菜单和 #mobile-app-menu 已退役。
    await b.send('Page.navigate',{url:`${service.origin}/?section=memory`})
    await b.wait('!!document.querySelector(".ln-settings .ln-memory-library:not([aria-busy=true])")')
    const agents = await host.request('members.list')
    const assistant = agents.find(agent => agent.isBuiltinPiPrimary) ?? agents[0]
    assert.ok(assistant?.agentId, 'the real Host must provide an assistant for explicit ownership')
    const ownerSelector = `[data-memory-owner=${JSON.stringify(assistant.agentId)}]`
    await b.wait(`!!document.querySelector(${JSON.stringify(ownerSelector)})`)
    assert.ok(await b.evaluate('!!document.querySelector("[data-memory-owner=unassigned]")'))
    await button('新增')
    await click('.memory-editor-dialog .memory-choice-field:last-child .memory-choice-trigger')
    await click(`[data-memory-choice-value=${JSON.stringify(assistant.agentId)}]`)
    await fill('.memory-editor-dialog textarea','手机创建的正文，完整保留。'); await fill('#memory-key-input','手机记忆'); await button('保存记忆')
    await b.wait('!document.querySelector(".memory-editor-dialog") && !!document.querySelector(".memory-library[data-mobile-detail]")')
    assert.equal(await b.evaluate('document.querySelector(".ln-memory-library .ln-picker-preview[aria-label]").textContent'),'手机创建的正文，完整保留。')
    const created = (await host.request('memory.list')).memories.find(m=>m.currentBody==='手机创建的正文，完整保留。')
    assert.ok(created)
    assert.equal(created.scope, 'companion')
    assert.equal(created.companionAgentId, assistant.agentId)
    await click('[aria-label="返回记忆列表"]'); await b.wait('!document.querySelector(".memory-library[data-mobile-detail]")')
    // 离开记忆页再按真实深链返回：列表仍是列表，不自动选中旧记录。
    await b.send('Page.navigate',{url:`${service.origin}/?section=preferences`})
    await b.wait('!!document.querySelector(".ln-settings") && !document.querySelector(".ln-memory-library")')
    await b.send('Page.navigate',{url:`${service.origin}/?section=memory`})
    await b.wait('!!document.querySelector(".ln-memory-library .ln-native-nav > button")')
    assert.equal(await b.evaluate('!!document.querySelector(".memory-library[data-mobile-detail]")'),false)
    await click('.ln-memory-library .ln-native-nav > button'); await b.wait('!!document.querySelector(".memory-library[data-mobile-detail]")')
    await button('修订'); await fill('.memory-editor-dialog textarea','手机修订后的完整正文。'); await button('保存修订')
    await b.wait('document.querySelector(".ln-memory-library .ln-picker-preview[aria-label]")?.textContent === "手机修订后的完整正文。"')
    const record=(await host.request('memory.list')).memories.find(m=>m.currentBody==='手机修订后的完整正文。')
    assert.equal(record.revisions.length,2)
    assert.equal(record.id, created.id)
    assert.equal(record.companionAgentId, assistant.agentId)
    // 版本记录是始终可见的原生分区：没有折叠壳可点，等价验证完整历史正文无需展开即可读。
    assert.ok(await b.evaluate('[...document.querySelectorAll(".ln-memory-library h2")].some(e => e.textContent.trim() === "版本记录")'))
    assert.ok(await b.evaluate('[...document.querySelectorAll(".ln-memory-library .ln-settings-row-description")].some(e => e.textContent.includes("手机修订后的完整正文。"))'))
    // 旧修订仍可读：版本记录必须同时保留修订前正文，不能只显示当前版本。
    assert.ok(await b.evaluate('[...document.querySelectorAll(".ln-memory-library .ln-settings-row-description")].some(e => e.textContent.includes("手机创建的正文，完整保留。"))'))
    assert.equal(await b.evaluate('document.documentElement.scrollWidth>innerWidth'),false)
    await b.capture(join(output,'phone-memory-details.png'))
    await click('[aria-label="返回记忆列表"]'); await b.wait('!document.querySelector(".memory-library[data-mobile-detail]")')
    await b.capture(join(output,'phone-memory-list.png'))
    assert.deepEqual(b.errors,[])
    await writeFile(join(output,'report.json'),JSON.stringify({productionWeb:true,realHost:true,runtime:false,create:true,revise:true,revisions:2,backAndReentry:true,noOverflow:true},null,2))
  } catch(error) { await b?.capture(join(output,'failure.png')).catch(()=>{}); throw error }
  finally { await b?.close(); await host.close(); await removeEphemeralRuntimeCampFilesRoot(dataDir,{temporaryDirectory:fixture}); await rm(fixture,{recursive:true,force:true}) }
})
