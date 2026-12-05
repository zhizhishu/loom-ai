// V01–V09 / U20–U21 共用薄辅助：只做配置校验、真实 UI 会话、取样与 canary 扫描。
// 规则：缺配置 = blocked(unrun)，绝不用假响应/假 DOM 换 pass；断言只读真实页面与真实 API。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export const blocked = message => { throw Object.assign(Error(message), { blocked: true }) }
export const guard = c => {
  if (!c || typeof c !== 'object' || !c.options || typeof c.options !== 'object') blocked('Evidence context c.options is required')
  return c
}
export const text = value => typeof value === 'string' ? value : ''
export const quoted = JSON.stringify
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/** `config` 必须是非空对象；`keys` 全部为非空字符串（或显式 allowNull 的字段）。 */
export function requireConfig(config, keys, label) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) blocked(`${label}: supply the ${label.split('.')[0]} config block`)
  const missing = keys.filter(key => typeof config[key] !== 'string' || !config[key].trim())
  if (missing.length) blocked(`${label} requires non-empty ${missing.join(', ')}`)
  return config
}

/** 证据浏览器在一个已登录的外部夹具 origin 上：先 navigate 再写 IndexedDB（about:blank 会落到不透明域）。 */
export async function adoptSession(c, browser, envName, origin) {
  if (typeof envName !== 'string' || !envName.trim()) blocked('sessionEnv must name an existing session environment variable')
  const value = await c.sessionFromEnv(envName)
  let session
  try { session = JSON.parse(value) } catch { session = null }
  if (!session || typeof session !== 'object' || !session.token || !session.ownerId)
    blocked(`Session env ${envName} must carry JSON {token, ownerId, expiresAt?} matching the BrowserSession schema`)
  if (!c.secrets.includes(session.token)) c.secrets.push(session.token)
  const record = { version: 1, origin, token: session.token, ownerId: session.ownerId, expiresAt: session.expiresAt ?? null }
  await browser.navigate(origin + '/')
  await browser.evaluate(`(async () => {
    const record = ${JSON.stringify(record)}
    const request = indexedDB.open('rovai-web-auth-v1', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('sessions')
    const db = await new Promise((resolveDb, rejectDb) => { request.onsuccess = () => resolveDb(request.result); request.onerror = () => rejectDb(Error('idb unavailable')) })
    await new Promise((resolveTx, rejectTx) => { const tx = db.transaction('sessions', 'readwrite'); tx.objectStore('sessions').put(record, ${quoted(origin)}); tx.oncomplete = resolveTx; tx.onerror = () => rejectTx(Error('idb put failed')) })
    db.close()
  })()`)
  return session
}

/** 打开 V/U2 段自己的已登录页面：origin + path（path 由配置给出，默认 '/'）。 */
export async function openSessionPage(c, name, config) {
  const origin = requireConfig(config, ['endpoint', 'sessionEnv'], 'v.endpoint').endpoint
  const browser = await c.newBrowser(name)
  c.browser = browser
  c.identity = null
  await adoptSession(c, browser, config.sessionEnv, origin)
  await browser.navigate(origin + (config.path ?? '/'))
  await browser.wait('!!document.querySelector(".web-authenticated-shell:not([hidden]), .ln-app, .ln-chat-header")', 60000)
  return browser
}

/** 在真实 composer 发一条消息；不碰任何请求拦截。 */
export async function sendMessage(c, body) {
  if (typeof body !== 'string' || !body.trim()) blocked('A non-empty message body is required')
  await c.browser.wait('document.querySelector(".ln-composer textarea")', 30000)
  await c.browser.evaluate(`(() => {
    const area = document.querySelector('.ln-composer textarea')
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(area, ${quoted(body)})
    area.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await c.browser.click(`(() => { const buttons = [...document.querySelectorAll('button')]; return buttons.find(button => (button.textContent || '').trim() === '发送消息' || (button.getAttribute('aria-label') || '') === '发送消息') })()`)
  await c.browser.wait('!document.querySelector(".ln-composer textarea")?.disabled', 30000).catch(() => {})
}

/** 等的是一条真正带上该标记的消息节点；超时即 fail（不是 skip）。 */
export async function waitMessage(c, marker, timeout = 90000) {
  const ok = await c.browser.wait(`[...document.querySelectorAll('article.ln-message')].some(node => (node.innerText || '').includes(${quoted(marker)}))`, timeout)
    .then(() => true).catch(() => false)
  assert.ok(ok, `real message containing the configured marker never appeared in the transcript (timeout ${timeout}ms)`)
  return c.browser.evaluate(`(() => { const node = [...document.querySelectorAll('article.ln-message')].reverse().find(item => (item.innerText || '').includes(${quoted(marker)})); return node ? node.outerHTML.length : 0 })()`)
}

/** 取样某个容器内的可见文本与结构计数（真实 DOM）。 */
export async function probe(c, selector) {
  return c.browser.evaluate(`(() => {
    const root = document.querySelector(${quoted(selector)})
    if (!root) return { found: false, text: '', svg: 0, paths: 0, imgLoaded: 0, charts: 0, tables: 0, katex: 0, katexError: 0 }
    const text = (root.innerText || '').trim()
    const imgs = [...root.querySelectorAll('img')]
    const chartContainers = [...root.querySelectorAll('[role="img"][aria-label]')]
    return {
      found: true, text: text.slice(0, 4000),
      svg: root.querySelectorAll('svg').length,
      paths: root.querySelectorAll('svg path, svg text').length,
      imgLoaded: imgs.filter(image => image.complete && image.naturalWidth > 0).length,
      charts: chartContainers.filter(node => node.querySelector('svg')).length,
      tables: root.querySelectorAll('table').length,
      katex: root.querySelectorAll('.katex').length,
      katexError: root.querySelectorAll('.katex-error').length
    }
  })()`)
}

/** canary 形态：原文 + 标准 base64 + URL-safe base64（不猜测，只覆盖声明的编码）。 */
export function canaryForms(value) {
  if (typeof value !== 'string' || !value) return []
  const forms = new Set([value, Buffer.from(value, 'utf8').toString('base64'), Buffer.from(value, 'utf8').toString('base64url')])
  return [...forms].filter(Boolean)
}

export function findCanaries(haystack, canaries) {
  const body = text(haystack), hits = []
  for (const canary of canaries) {
    if (!canary || typeof canary.value !== 'string') continue
    for (const form of canaryForms(canary.value)) if (body.includes(form)) hits.push({ name: canary.name ?? 'canary', form: form === canary.value ? 'plain' : 'encoded' })
  }
  return hits
}

/** 记录并断言：给定真实页面文本不得含任何 canary。 */
export async function assertNoCanaries(c, label, haystacks, canaries) {
  const hits = haystacks.flatMap(entry => findCanaries(entry.text, canaries).map(hit => ({ ...hit, surface: entry.surface })))
  await c.receipt(`canary-scan-${label}`, { surfaces: haystacks.map(entry => entry.surface), canaries: canaries.map(canary => canary.name ?? 'canary'), hits })
  assert.deepEqual(hits, [], `${label}: credential canaries leaked through a real product surface`)
}

/** 下载：CDP download 目录 + 完整落盘 + sha256，返回绝对路径与摘要。 */
export async function downloadArtifact(c, directory, action) {
  const { mkdir, readdir } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { stat } = await import('node:fs/promises')
  await mkdir(directory, { recursive: true })
  await c.browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: directory, eventsEnabled: true })
  const before = new Set(await readdir(directory))
  await action()
  const deadline = Date.now() + 30000
  while (Date.now() < deadline) {
    const names = (await readdir(directory)).filter(name => !before.has(name))
    if (names.length && !names.some(name => name.endsWith('.crdownload'))) {
      const path = join(directory, names[0])
      if ((await stat(path)).size > 0) {
        const bytes = await readFile(path)
        return { path, sha256: sha256(bytes), size: bytes.length }
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw Error('Browser download completion unproven')
}
