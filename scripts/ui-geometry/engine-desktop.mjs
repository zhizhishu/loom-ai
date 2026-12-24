import assert from 'node:assert/strict'
import { join } from 'node:path'

// Exercise production controls with a local in-memory framebuffer, not a live account.
export async function checkControls(browser, origin, out, width, height) {
  const url = origin + '/controls?width=' + width
  const q = s => 'document.querySelector(' + JSON.stringify(s) + ')'
  const engine = q('[data-testid="composer-model"]')
  const canvas = q('.ln-rfb canvas')
  const save = async name => {
    await browser.evaluate('Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(()=>{}))).then(()=>true)')
    await browser.capture(join(out, width + '-G10-' + name + '.png'))
  }
  const click = async selector => browser.click(q(selector))
  await browser.send('Emulation.setDeviceMetricsOverride', {width,height,deviceScaleFactor:1,mobile:width < 520})
  await browser.send('Page.navigate', {url})
  await browser.wait('location.href === ' + JSON.stringify(url) + ' && !!' + engine)
  assert.equal(await browser.evaluate(engine + '.textContent'), 'deepseek-v4.1-flash')
  assert.equal(await browser.evaluate('document.querySelectorAll(".ln-composer-footer .ln-permission-chip").length'), 0)
  await save('single')
  await browser.click(engine)
  await browser.wait('!!document.querySelector("[role=menuitemradio]")')
  const menu = await browser.evaluate('document.querySelector("[role=menu]").innerText')
  assert.match(menu, /deepseek-v4.1-flash/)
  assert.doesNotMatch(menu, /pi:\/\/|Pi native default|测试助手/)
  await save('models')
  await browser.key('Escape')
  await browser.wait('!document.querySelector("[role=menu]")')
  const point = await browser.evaluate('(() => {const b=' + engine + '.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()')
  if (width < 520) {
    await browser.send('Emulation.setTouchEmulationEnabled',{enabled:true})
    try {
      await browser.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]})
      await browser.wait(engine + '.dataset.longPressArmed === "true"', 3000)
      await browser.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    } finally { await browser.send('Emulation.setTouchEmulationEnabled',{enabled:false}) }
  } else {
    for (const type of ['mousePressed','mouseReleased']) await browser.send('Input.dispatchMouseEvent',{type, ...point,button:'right',clickCount:1})
  }
  await browser.wait('document.querySelectorAll(".ln-permission-chip").length === 2')
  assert.equal(await browser.evaluate('window.controlStats.writes'), 0)
  await save('permissions')
  await click('.ln-permission-chip[data-state="unchecked"]')
  await browser.wait('document.querySelector(".ln-permission-chip[data-state=checked]")?.textContent.includes("全权限")')
  assert.equal(await browser.evaluate('window.controlStats.writes'), 1)
  await browser.key('Escape')
  await browser.wait('!document.querySelector("[role=menu]")')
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
  await browser.click(canvas)
  const clicks = await browser.evaluate('window.controlStats.clicks')
  assert.equal(clicks.length, 1)
  assert.ok(Math.abs(clicks[0][0] - 480) <= 1 && Math.abs(clicks[0][1] - 300) <= 1, 'wrong scaled pointer: ' + clicks[0])
  await click('.ln-rfb [aria-label="退出全屏"]')
  await browser.wait('!!document.querySelector(".ln-rfb[data-expanded=false]") && !document.fullscreenElement')
  assert.equal(await browser.evaluate('window.originalCanvas === ' + canvas), true)
  assert.equal(await browser.evaluate('window.controlStats.connects'), 1)
  assert.equal(await browser.evaluate('!!document.querySelector(".ln-computer-screen.is-controlled")'), false)
  if (browser.errors.length) throw Error(browser.errors.join('\n'))
  return {width, height, permissionUpdates:1, connections:1, clicks}
}
