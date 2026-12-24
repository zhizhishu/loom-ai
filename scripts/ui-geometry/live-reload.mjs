import assert from 'node:assert/strict'

export async function checkLiveFixture(browser, origin) {
  // The ticket is synthetic. Only this initial document injects 429; reloads
  // must restore the same tab through /session without a new login ticket.
  await browser.send('Page.navigate', { url: origin + '/g8#login-ticket=' + 'b'.repeat(64) })
  const ready = 'location.pathname === "/g8" && !!document.querySelector(\'[data-message-id="answer"] .ln-thinking-toggle\')'
  await browser.wait('window.geometryLive?.attempts === 1 && !!window.geometryLive.reply')
  assert.equal(await browser.evaluate('!!document.querySelector(".web-authenticated-shell")'), false, 'G8: no pre-adapter witness')
  await browser.evaluate('window.geometryMountAdapter()')
  await browser.wait(ready)
  assert.equal(await browser.evaluate('window.geometryLive.attempts'), 1, 'G8: mounting the adapter opened a second stream')
  const rows = () => [...document.querySelectorAll('.ln-conversations > :is(.ln-conversation-row,.ln-primary-hero)')]
    .map(e => e.getAttribute('data-sortable-id') || e.querySelector('strong')?.textContent)
  const rowExpression = '(' + rows.toString() + ')()'
  const before = await browser.evaluate(rowExpression)
  assert.ok(before.length > 0, 'G8: no conversation baseline')
  await browser.evaluate(`(() => {
    const expected = ${JSON.stringify(JSON.stringify(before))}
    const faults = window.geometryLive.faults = []
    const check = () => {
      if (JSON.stringify(${rowExpression}) !== expected && !faults.includes('rows')) faults.push('rows')
      for (const [id, text] of [['question','请帮我检查这份记录。'],['answer','检查结果如下。']]) {
        const message = document.querySelector('[data-message-id="' + id + '"]')
        if ((!message?.getClientRects().length || !message.innerText.includes(text)) && !faults.includes(id)) faults.push(id)
      }
      if (/服务连接已中断|service connection (?:has been |was )?(?:lost|interrupted)/i.test(document.body.innerText) && !faults.includes('offline')) faults.push('offline')
    }
    new MutationObserver(check).observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true})
    check()
  })()`)
  const reads = []
  for (let attempt = 1; attempt <= 2; attempt++) {
    await browser.evaluate('window.geometryLive.reply()')
    // The next fetch is held before its response: the client has processed the
    // preceding 429. An old offline gate cannot serve this ordinary UI refresh.
    await browser.wait('window.geometryLive.attempts === ' + (attempt + 1) + ' && !!window.geometryLive.reply')
    const previous = await browser.evaluate('window.geometryLive.navigationReads')
    await browser.evaluate('window.dispatchEvent(new Event("focus"))')
    await browser.wait('window.geometryLive.navigationReads > ' + previous)
    reads.push(await browser.evaluate('window.geometryLive.navigationReads'))
  }
  const previous = await browser.evaluate('window.geometryLive.navigationReads')
  await browser.evaluate('window.geometryLive.reply()')
  // The successful stream's resync must reach the *mounted* adapter.
  await browser.wait('window.geometryLive.navigationReads > ' + previous)
  const result = await browser.evaluate('({statuses:window.geometryLive.statuses, faults:window.geometryLive.faults})')
  assert.deepEqual(result.statuses, [429,429,200], 'G8: wrong subscription sequence')
  assert.deepEqual(result.faults, [], 'G8: conversation rows, chat contents or service notice changed')
  const reloadRows = []
  for (let i = 0; i < 2; i++) {
    await browser.evaluate('window.geometryOldDocument = true')
    await browser.send('Page.reload')
    await browser.wait('!window.geometryOldDocument && ' + ready + ' && window.geometryLive?.sessions > 0 && window.geometryLive.statuses.includes(200)')
    assert.deepEqual(await browser.evaluate(rowExpression), before, 'G8: reload changed the conversation list')
    assert.deepEqual(await browser.evaluate('window.geometryLive.statuses'), [200], 'G8: reload opened duplicate streams')
    reloadRows.push(before.length)
  }
  // Start each successive reload as soon as the next document subscribes.
  // No settle delay. A marker proves Chrome didn't coalesce reload requests.
  const burst = []
  for (let attempt = 0; attempt < 5; attempt++) {
    await browser.evaluate('window.geometryOldDocument = true')
    await browser.send('Page.reload')
    await browser.wait('!window.geometryOldDocument && window.geometryLive?.sessions > 0 && window.geometryLive.attempts > 0')
    const statuses = await browser.evaluate('window.geometryLive.statuses')
    assert.deepEqual(statuses, [200], 'G8: rapid reload did not restore exactly one stream')
    burst.push(statuses)
  }
  await browser.wait(ready)
  assert.deepEqual(await browser.evaluate(rowExpression), before, 'G8: rapid reload changed conversation rows')
  const recovered = await browser.evaluate(`(() => {
    const text = id => document.querySelector('[data-message-id="' + id + '"]')?.innerText ?? ''
    return window.geometryLive.attempts === 1 && text('question').includes('请帮我检查这份记录。') &&
      text('answer').includes('检查结果如下。') && !/服务连接已中断|service connection (?:has been |was )?(?:lost|interrupted)/i.test(document.body.innerText)
  })()`)
  assert.equal(recovered, true, 'G8: missing chat, duplicate stream or disconnected after burst')
  if (browser.errors.length) throw Error(browser.errors.join('\n'))
  return { statuses: result.statuses, beforeRows: before.length, readsAfter429: reads, reloadRows, burst }
}
