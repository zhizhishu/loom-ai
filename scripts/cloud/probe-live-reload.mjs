import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { launchAcceptanceBrowser, pause, signInWithAdministratorToken } from '../lib/host-web-browser.mjs'

const report = { ok: false, baselineRows: null, reloads: [], event429s: 0 }
let browser, profile, stage = 'arguments'
let failed = false

// Never include a helper error, page text, request body or screenshot in this report.
function fail(code) {
  failed = true
  report.failure ??= code
}
function monitorNotices() {
  window.probeDisconnectNotice = false
  const check = () => {
    if (window.probeDisconnectNotice) return
    for (const el of document.querySelectorAll('.ln-notice,.web-live-bar,.web-recovery-error,[role="alert"],[role="status"]')) {
      if (el.closest('[data-message-id]') || !el.checkVisibility({ checkVisibilityCSS: true })) continue
      if (/服务连接已中断|正在重新连接|实时更新重连中|reconnecting|service connection (?:has been |was )?(?:lost|interrupted)/i.test(el.innerText)) {
        window.probeDisconnectNotice = true
        return
      }
    }
  }
  new MutationObserver(check).observe(document, { childList: true, subtree: true, characterData: true, attributes: true })
  check()
}
const rowCount = "document.querySelectorAll('.ln-conversations > :is(.ln-conversation-row,.ln-primary-hero)').length"
const eventStatuses = pos => browser.responses.slice(pos).filter(r => r.path === '/api/v1/events').map(r => r.status)

try {
  const { values } = parseArgs({ options: { origin: { type: 'string' }, 'token-file': { type: 'string' }, reloads: { type: 'string', default: '5' } } })
  const url = new URL(values.origin)
  if (url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash || !values['token-file'] || !/^[1-9]\d*$/.test(values.reloads)) throw Error()
  const reloads = Number(values.reloads)
  if (!Number.isSafeInteger(reloads)) throw Error()
  report.requestedReloads = reloads
  stage = 'launch'
  profile = await mkdtemp(join(tmpdir(), 'loom-live-reload-'))
  browser = await launchAcceptanceBrowser({ executable: process.env.CHROME_PATH || 'google-chrome', args: [
    '--headless=new','--no-first-run','--disable-background-networking','--disable-dev-shm-usage',
    ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    '--user-data-dir=' + profile,'--remote-debugging-port=0','about:blank'
  ], startupBudgetMs: 30_000 })
  await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: '(' + monitorNotices.toString() + ')()' })
  stage = 'login-page'
  await browser.send('Page.navigate', { url: url.origin })
  const sameOrigin = 'location.origin === ' + JSON.stringify(url.origin)
  await browser.wait(sameOrigin + ' && !!document.querySelector("#administrator-token")', 30_000)
  stage = 'token-file'
  let token = (await readFile(values['token-file'], 'utf8')).trim()
  if (!token || /[\r\n]/.test(token)) throw Error()
  stage = 'login'
  try { await signInWithAdministratorToken(browser, token) } finally { token = '' }
  stage = 'baseline'
  const ready = sameOrigin + ' && !!document.querySelector(".web-authenticated-shell:not([hidden]) .ln-conversations")'
  await browser.wait(ready + ' && ' + rowCount + ' > 0', 30_000)
  await pause(8_000)
  report.baselineRows = await browser.evaluate(rowCount)
  report.baselineShell = await browser.evaluate(ready)
  report.baselineEventStatuses = eventStatuses(0)
  report.baselineNotice = await browser.evaluate('window.probeDisconnectNotice')
  if (!report.baselineShell || !report.baselineRows || !report.baselineEventStatuses.includes(200) || report.baselineNotice !== false) fail('baseline-not-healthy')
  for (let reload = 1; reload <= reloads; reload++) {
    stage = 'reload-' + reload
    const pos = browser.responses.length
    await browser.evaluate('window.probeOldDocument = true')
    await browser.send('Page.reload')
    await browser.wait(sameOrigin + ' && !window.probeOldDocument && typeof window.probeDisconnectNotice === "boolean"')
    await pause(8_000)
    const view = await browser.evaluate('({ shell: (' + ready + '), rows: ' + rowCount + ', notice: window.probeDisconnectNotice })')
    const statuses = eventStatuses(pos)
    const ok = view.shell && view.rows === report.baselineRows && view.notice === false && statuses.includes(200) && !statuses.includes(429)
    report.reloads.push({ reload, rows: view.rows, shell: view.shell, disconnectNotice: view.notice, eventStatuses: statuses, ok })
    if (!ok) fail('reload-not-healthy')
  }
} catch { fail(stage) }
finally {
  if (browser) {
    report.event429s = eventStatuses(0).filter(status => status === 429).length
    if (report.event429s) fail('events-rate-limited')
    try { await browser.close() } catch { fail('browser-cleanup') }
  }
  if (profile) try { await rm(profile, { recursive: true, force: true, maxRetries: 3 }) } catch { fail('profile-cleanup') }
}
report.ok = !failed
console.log(JSON.stringify(report, null, 2))
if (failed) process.exitCode = 1
