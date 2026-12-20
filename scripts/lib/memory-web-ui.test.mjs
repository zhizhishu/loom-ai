import assert from 'node:assert/strict'
import test from 'node:test'
import { cp, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { launchHost, within } from './host-test-client.mjs'
import { launchAcceptanceBrowser, signInWithAdministratorToken } from './host-web-browser.mjs'
import { coreDataDirectoryArguments, removeEphemeralRuntimeCampFilesRoot } from './runtime-camp-files-root.mjs'

// The fresh Host has no suggestion producer without a Runtime. Do not seed its DB,
// fake a successful accept, or report mock UI coverage as a real Host write.
function assertLegalKeys(keys) {
  assert.ok(Array.isArray(keys) && keys.length >= 1 && keys.length <= 3)
  let total = 0
  for (const key of keys) {
    assert.equal(typeof key, 'string')
    assert.equal(key, key.trim())
    assert.doesNotMatch(key, /[|\p{Cc}]/u)
    assert.ok(!['memory','remember','important','general','note','thing','stuff','记忆','重要','通用','其他'].includes(key.toLowerCase()))
    const bytes = Buffer.byteLength(key, 'utf8')
    assert.ok(bytes >= 2 && bytes <= 24)
    total += bytes
  }
  assert.ok(total <= 48)
}

test('memory feed does not reopen a prompt or obsolete review scheduling controls', async () => {
  for (const path of ['MemoryLibrary.tsx', 'loom-native/MemoryFeedPrimitives.tsx']) {
    const source = await readFile(new URL(`../../apps/desktop/src/renderer/src/${path}`, import.meta.url), 'utf8')
    for (const removed of ['window.prompt', '当前提醒', '设置复核时间', '设置下次复核']) assert.ok(!source.includes(removed))
  }
})

test('phone Memory uses production Web navigation and real Host writes', { timeout: 90_000 }, async () => {
  const repository = resolve(import.meta.dirname, '../..')
  const fixture = await realpath(await mkdtemp(join(tmpdir(), 'loom-memory-web-')))
  const dataDir = join(fixture, 'core'), output = process.env.LOOM_MEMORY_WEB_OUTPUT ?? join(fixture, 'evidence')
  await mkdir(output, { recursive: true })
  console.log(JSON.stringify({ dataDir, skillLibraryRoot: join(dataDir,'skills'), mcpConfigPath: join(dataDir,'mcp.json'), runtime: false }))
  const host = launchHost(process.env.LOOM_HOST_BIN ?? join(repository,'target/debug',process.platform==='win32'?'loom-host.exe':'loom-host'), [...coreDataDirectoryArguments(dataDir),'--skill-library-root',join(dataDir,'skills'),'--mcp-config-path',join(dataDir,'mcp.json')], { cwd: repository })
  let b
  try {
    await within(host.ready)
    const uiDirectory = join(fixture,'web')
    await cp(process.env.LOOM_WEB_UI ?? join(repository,'out/web'),uiDirectory,{recursive:true})
    const service = await host.request('host.web.start',{listen:'127.0.0.1:0',uiDirectory})
    b = await launchAcceptanceBrowser({ executable: process.env.LOOM_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args:['--headless=new',`--user-data-dir=${join(fixture,'chrome')}`,'--no-first-run','--disable-background-networking','--remote-debugging-port=0',...(process.platform==='linux'?['--no-sandbox']:[]),'about:blank'] })
    await b.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true})
    await b.send('Emulation.setTouchEmulationEnabled',{enabled:true})
    const testId = id => `[data-testid=${JSON.stringify(id)}]`
    const element = selector => `document.querySelector(${JSON.stringify(selector)})`
    const present = selector => b.wait(`Boolean(${element(selector)})`)
    const gone = selector => b.wait(`!(${element(selector)})`)
    const tap = async selector => {
      const target = element(selector)
      await b.wait(`Boolean(${target}) && !(${target}).disabled && (${target}).getClientRects().length > 0`)
      const center = await b.evaluate(`(async () => {
        const el = ${target}
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const r = el.getBoundingClientRect()
        const x = r.x + r.width / 2, y = r.y + r.height / 2
        if (!el.contains(document.elementFromPoint(x, y))) throw Error('Phone tap target is covered: ' + ${JSON.stringify(selector)})
        return { x, y }
      })()`)
      await b.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [center] })
      await b.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    }
    const fill = async (selector, value) => {
      await tap(selector)
      await b.evaluate(`(${element(selector)}).select()`)
      await b.send('Input.insertText', { text: value })
    }
    const assertNoOverflow = async () => {
      const [viewport, content] = await b.evaluate('[document.documentElement.clientWidth, document.documentElement.scrollWidth]')
      assert.equal(viewport, 390)
      assert.equal(content, viewport)
    }
    const list = async () => (await host.request('memory.list')).memories
    await b.send('Page.navigate', { url: service.origin })
    await signInWithAdministratorToken(b, service.administratorToken)
    await present('.ln-app')
    const enter = async () => {
      await b.send('Page.navigate', { url: `${service.origin}/?section=memory` })
      await present('.ln-settings .ln-mem-feed-page')
      await present(testId('memory-create-button'))
      await present(testId('memory-distill-toggle'))
    }
    await enter()
    const agents = await host.request('members.list')
    const assistant = agents.find(agent => agent.isBuiltinPiPrimary) ?? agents[0]
    assert.ok(assistant?.agentId, 'real Host must provide a companion')
    const owner = `[data-memory-owner=${JSON.stringify(assistant.agentId)}]`
    await present(owner)
    assert.deepEqual(await host.request('memory.hearthReviewItems.list'), [])
    assert.equal(await b.evaluate(`!!${element(testId('memory-suggestions-banner'))}`), false)
    assert.equal(await b.evaluate('!!document.querySelector("[data-memory-owner=unassigned]")'), false)
    // This empty, offline fixture has no completed runs: a genuine zero-result run, not a fabricated proposal.
    const toggle = testId('memory-distill-toggle'), mode = testId('memory-distill-mode')
    await present(toggle)
    await b.wait(`${element(toggle)}.getAttribute('aria-checked') === 'true'`)
    await tap(toggle)
    await gone(mode)
    assert.equal((await host.request('memory.distill.get', {})).enabled, false)
    await tap(toggle)
    await present(mode)
    await tap(mode + ' button:nth-child(2)')
    await b.wait(`${element(mode + ' button:nth-child(2)')}.getAttribute('aria-pressed') === 'true'`)
    assert.equal((await host.request('memory.distill.get', {})).autoApply, true)
    await tap(mode + ' button:first-child')
    await b.wait(`${element(mode + ' button:first-child')}.getAttribute('aria-pressed') === 'true'`)
    assert.equal((await host.request('memory.distill.get', {})).autoApply, false)
    await tap(testId('memory-distill-run'))
    await present('.ln-mem-distill-bar [role=status]')
    const distill = await host.request('memory.distill.get', {})
    assert.ok(distill.lastRunAt && !distill.lastError)
    assert.equal(distill.lastAppliedCount, 0)
    assert.equal(distill.lastProposedCount, 0)
    await assertNoOverflow()
    // From All, one tap opens the preselected primary assistant. Do not choose an owner here.
    await tap(testId('memory-create-button'))
    await present('#memory-body-input')
    assert.equal(await b.evaluate('!!document.querySelector("#memory-key-input")'), false)
    const original = '每周报告先给结论，再列出行动项。'
    const revised = '部署结束后，记录冒烟验证的结果。'
    await fill('#memory-body-input', original)
    await assertNoOverflow()
    await tap(testId('memory-save'))
    await gone('.memory-editor-dialog')
    const created = (await list()).find(row => row.currentBody === original)
    assert.ok(created)
    assert.equal(created.scope, 'companion')
    assert.equal(created.companionAgentId, assistant.agentId)
    assertLegalKeys(created.currentRetrievalKeys)
    const card = testId(`memory-row-${created.id}`)
    const body = card + ' .ln-mem-card-body'
    await b.wait(`${element(body)}?.textContent === ${JSON.stringify(original)}`)
    await tap('[data-memory-owner="all"]')
    await present(card)
    const another = agents.find(agent => agent.agentId !== assistant.agentId && !agent.removedAt)
    if (another) {
      await tap(`[data-memory-owner=${JSON.stringify(another.agentId)}]`)
      await gone(card)
    }
    await tap(owner)
    await present(card)
    await assertNoOverflow()
    await b.capture(join(output, 'phone-memory-list.png'))

    await tap(testId(`memory-revise-${created.id}`))
    const edit = card + ' textarea'
    await present(edit)
    assert.equal(await b.evaluate(`${element(edit)}.value`), original)
    assert.equal(await b.evaluate('!!document.querySelector(".memory-editor-dialog")'), false)
    await fill(edit, revised)
    await b.capture(join(output, 'phone-memory-edit.png'))
    await tap(testId(`memory-inline-save-${created.id}`))
    await b.wait(`${element(body)}?.textContent === ${JSON.stringify(revised)}`)
    const updated = (await list()).find(row => row.id === created.id)
    assert.equal(updated?.currentBody, revised)
    assert.equal(updated.version, created.version + 1)
    assert.notEqual(updated.currentRevisionId, created.currentRevisionId)
    assert.equal(updated.companionAgentId, assistant.agentId)
    assertLegalKeys(updated.currentRetrievalKeys)

    await b.send('Page.navigate', { url: `${service.origin}/?section=preferences` })
    await present('.ln-settings')
    await gone('.ln-memory-library')
    await enter()
    await b.wait(`${element(body)}?.textContent === ${JSON.stringify(revised)}`)
    const forget = testId(`memory-forget-${created.id}`)
    const dialog = '.ln-confirm-dialog[role="alertdialog"]'
    await tap(forget)
    await present(dialog)
    // Check actual placement in both axes, not merely a class name.
    await b.wait(`(() => { const r = ${element(dialog)}.getBoundingClientRect()
      return Math.abs(r.left + r.width / 2 - innerWidth / 2) <= 4
        && Math.abs(r.top + r.height / 2 - innerHeight / 2) <= 4 })()`)
    await assertNoOverflow()
    await b.capture(join(output, 'phone-memory-forget.png'))
    await tap(dialog + ' button:not(.is-danger)')
    await gone(dialog)
    assert.equal((await list()).find(row => row.id === created.id)?.currentBody, revised)
    await tap(forget)
    await tap(dialog + ' button.is-danger')
    await gone(dialog)
    await gone(card)
    const tombstone = (await list()).find(row => row.id === created.id)
    assert.equal(tombstone?.lifecycle, 'forgotten')
    assert.equal(tombstone.currentBody, null)
    assert.deepEqual(tombstone.currentRetrievalKeys, [])
    assert.ok(tombstone.revisions.every(revision => revision.body === null))
    assert.deepEqual(b.errors, [])
    await writeFile(join(output, 'report.json'), JSON.stringify({
      productionWeb: true, realHost: true, runtime: false, viewport: '390x844', touch: true,
      create: true, automaticKeys: true, ownerFilter: true, excludedOtherOwner: Boolean(another),
      inlineRevise: true, persistedOnReentry: true, centeredForget: true, cancelledThenForgotten: true,
      distillToggleAndMode: true, distillEmptyRun: true, zeroPendingBannerHidden: true, pendingActionCoverage: 'mock RPC in MemorySection.web.test.tsx, not real Host', noOverflow: true
    }, null, 2))
  } catch(error) { await b?.capture(join(output,'failure.png')).catch(()=>{}); throw error }
  finally { await b?.close(); await host.close(); await removeEphemeralRuntimeCampFilesRoot(dataDir,{temporaryDirectory:fixture}); await rm(fixture,{recursive:true,force:true}) }
})
