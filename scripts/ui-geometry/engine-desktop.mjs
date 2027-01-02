import assert from 'node:assert/strict'
import { join } from 'node:path'

// Exercise production controls with a local in-memory framebuffer, not a live account.
export async function checkControls(browser, origin, out, width, height) {
  const url = origin + '/controls?width=' + width
  const q = s => 'document.querySelector(' + JSON.stringify(s) + ')'
  const engine = q('.ln-inspector .ln-profile-model-controls [data-testid="composer-model"]')
  const canvas = q('.ln-rfb canvas')
  const save = async name => {
    await browser.evaluate('Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(()=>{}))).then(()=>true)')
    await browser.capture(join(out, width + '-G10-' + name + '.png'))
  }
  const click = async selector => browser.click(q(selector))
  const enginePoint = () => browser.evaluate(`(() => {
    const el = ${engine}
    const r = el.getBoundingClientRect()
    const x = r.x + r.width / 2, y = r.y + r.height / 2
    const min = innerWidth <= 520 ? 44 : 1
    if (r.width < min || r.height < min || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      || !el.contains(document.elementFromPoint(x, y))) throw Error('Unreachable profile model picker: ' + JSON.stringify(r))
    return { x, y }
  })()`)
  const openAccessMenu = async () => {
    const point = await enginePoint()
    if (width < 520) {
      await browser.send('Emulation.setTouchEmulationEnabled',{enabled:true})
      try {
        await browser.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]})
        await browser.wait(engine + '.dataset.longPressArmed === "true"', 3000)
        await browser.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
      } finally { await browser.send('Emulation.setTouchEmulationEnabled',{enabled:false}) }
    } else {
      for (const type of ['mousePressed','mouseReleased']) await browser.send('Input.dispatchMouseEvent',{type, ...point,button:'right',buttons:type==='mousePressed'?2:0,clickCount:1})
    }
  }
  const clickCanvasOffset = async (dx, dy) => {
    await browser.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
    const settled = await browser.evaluate(`(() => {
      const el = ${canvas}
      const screen = document.querySelector('.ln-rfb .ln-computer-screen')
      const r = el.getBoundingClientRect()
      const s = screen.getBoundingClientRect()
      const x = r.x + r.width / 2 + (${dx})
      const y = r.y + r.height / 2 + (${dy})
      if (x < s.left || x > s.right || y < s.top || y > s.bottom) throw Error('Canvas target scrolled out of view: ' + JSON.stringify({x, y, s}))
      const hit = document.elementFromPoint(x, y)
      if (hit !== el) throw Error('Canvas target is covered: ' + (hit?.className || hit?.tagName || 'none'))
      return { x, y }
    })()`)
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...settled, button: 'none', buttons: 0 })
    await browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...settled, button: 'left', buttons: 1, clickCount: 1 })
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...settled, button: 'left', buttons: 0, clickCount: 1 })
  }
  await browser.send('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor:1,mobile:width < 520})
  await browser.send('Page.navigate', {url})
  await browser.wait('location.href === ' + JSON.stringify(url) + ' && !!' + engine)
  assert.equal(await browser.evaluate(engine + '.textContent'), 'deepseek-v4.1-flash')
  assert.equal(await browser.evaluate('document.querySelectorAll("[data-testid=composer-model]").length'), 1)
  assert.equal(await browser.evaluate('document.querySelectorAll(".ln-composer-footer .ln-composer-picker").length'), 0)
  assert.equal(await browser.evaluate('document.querySelectorAll(".ln-composer-footer .ln-permission-chip").length'), 0)
  await save('single')
  const tap = await enginePoint()
  if (width < 520) {
    await browser.send('Emulation.setTouchEmulationEnabled',{enabled:true})
    try {
      await browser.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[tap]})
      await browser.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    } finally { await browser.send('Emulation.setTouchEmulationEnabled',{enabled:false}) }
  } else {
    await browser.click(engine)
  }
  await browser.wait('!!document.querySelector("[role=menuitemradio]")')
  const menu = await browser.evaluate('document.querySelector("[role=menu]").innerText')
  assert.match(menu, /deepseek-v4.1-flash/)
  assert.doesNotMatch(menu, /pi:\/\/|Pi native default|测试助手/)
  assert.equal(await browser.evaluate('document.querySelectorAll(".ln-permission-chip").length'), 0)
  assert.equal(await browser.evaluate('window.controlStats.writes'), 0)
  await save('models')
  await browser.key('Escape')
  await browser.wait('!document.querySelector("[role=menu]")')
  // Steps 1..5 visit two -> one-b -> two -> one -> one-b: five real, adjacent-distinct switches.
  const steps = [
    { title: '二号单聊', assistant: 'duo' }, { title: '单聊二窗', assistant: 'solo' }, { title: '二号单聊', assistant: 'duo' },
    { title: '单聊测试', assistant: 'solo' }, { title: '单聊二窗', assistant: 'solo' }
  ]
  const title = 'document.querySelector(".ln-identity-pill strong")?.textContent'
  let previous = await browser.evaluate(title)
  assert.equal(previous, '单聊测试')
  for (let step = 1; step <= 5; step++) {
    const target = steps[step - 1]
    // Step 2 switches while the previous thread's access menu is still open.
    const menuOpenBefore = step === 2
    if (menuOpenBefore) assert.equal(await browser.evaluate('document.querySelectorAll(".ln-permission-chip").length'), 2)
    await browser.evaluate(`window.switchThread(${step}); true`)
    await browser.wait(title + ' === ' + JSON.stringify(target.title) + ' && !!' + engine + ' && !document.querySelector("[role=menu]")')
    assert.notEqual(target.title, previous)
    previous = target.title
    if (menuOpenBefore) assert.equal(await browser.evaluate('document.querySelectorAll(".ln-permission-chip").length'), 0)
    assert.equal(await browser.evaluate('document.querySelectorAll(".ln-composer-footer .ln-permission-chip").length'), 0)
    await openAccessMenu()
    await browser.wait('document.querySelectorAll(".ln-permission-chip").length === 2')
    assert.equal(await browser.evaluate(title), target.title)
    assert.equal(await browser.evaluate('window.controlStats.reads.at(-1)'), target.assistant)
    assert.equal(await browser.evaluate('document.querySelectorAll(".ln-composer-footer .ln-permission-chip").length'), 0)
    assert.equal(await browser.evaluate('window.controlStats.writes'), 0)
    if (step !== 1 && step < 5) {
      await browser.key('Escape')
      await browser.wait('document.querySelectorAll(".ln-permission-chip").length === 0')
    }
  }
  await save('permissions')
  await click('.ln-permission-chip[data-state="unchecked"]')
  await browser.wait('document.querySelector(".ln-permission-chip[data-state=checked]")?.textContent.includes("全权限")')
  assert.equal(await browser.evaluate('window.controlStats.writes'), 1)
  assert.deepEqual(await browser.evaluate('window.controlStats.written'), ['solo'])
  await browser.key('Escape')
  await browser.wait('!document.querySelector("[role=menu]") && document.querySelectorAll(".ln-permission-chip").length === 0')
  await browser.evaluate('window.showDesktop()')
  await browser.wait('document.querySelector(".ln-rfb canvas")?.width === 960 && document.querySelector(".ln-rfb [role=status]")?.textContent === "仅观看"')
  await browser.evaluate('window.originalCanvas = ' + canvas + '; true')
  await click('.ln-rfb [aria-label="全屏查看"]')
  await browser.wait(canvas + '.getBoundingClientRect().width >= innerWidth * 0.9')
  await save('desktop')
  await click('.ln-rfb [aria-label="原始尺寸"]')
  await browser.wait(canvas + '.getBoundingClientRect().width === 960')
  await click('.ln-rfb [aria-label="放大"]')
  await browser.wait(canvas + '.getBoundingClientRect().width === 1200')
  assert.deepEqual(await browser.evaluate('window.controlStats.clicks'), [])
  await browser.click('[...document.querySelectorAll(".ln-rfb button")].find(b => b.textContent === "接管操作")')
  await browser.wait('!!document.querySelector(".ln-computer-screen.is-controlled")')
  await save('desktop-125')
  await clickCanvasOffset(0, 0)
  await clickCanvasOffset(80, 50)
  const clicks = await browser.evaluate('window.controlStats.clicks')
  assert.equal(clicks.length, 2)
  assert.ok(Math.abs(clicks[0][0] - 480) <= 1 && Math.abs(clicks[0][1] - 300) <= 1, 'wrong center pointer: ' + clicks[0])
  assert.ok(Math.abs(clicks[1][0] - 544) <= 1 && Math.abs(clicks[1][1] - 340) <= 1, 'wrong off-center pointer: ' + clicks[1])
  await click('.ln-rfb [aria-label="退出全屏"]')
  await browser.wait('!!document.querySelector(".ln-rfb[data-expanded=false]") && !document.fullscreenElement')
  assert.equal(await browser.evaluate('window.originalCanvas === ' + canvas), true)
  assert.equal(await browser.evaluate('window.controlStats.connects'), 1)
  assert.equal(await browser.evaluate('!!document.querySelector(".ln-computer-screen.is-controlled")'), false)
  if (browser.errors.length) throw Error(browser.errors.join('\n'))
  return {width, height, permissionUpdates:1, connections:1, clicks}
}
