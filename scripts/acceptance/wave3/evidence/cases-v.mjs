// V01–V09：Mikka 渲染面 / 真模型绘图 / DSH Office / RokBot 画布 / 公开分享撤销。
// 每条都是真实页面或真实进程的断言：配置缺失 → blocked(unrun)，产品缺控件 → fail（带上明确 reason），
// 绝不注入假响应、假 HTML 或硬编码 pass。共享辅助见 v-u2-contract.mjs。
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import {
  blocked, guard, requireConfig, openSessionPage, sendMessage, waitMessage, probe,
  text, quoted, sha256, downloadArtifact
} from './v-u2-contract.mjs'

const CHART_SELECTORS = {
  bar: '.recharts-bar-rectangle',
  line: '.recharts-line-curve',
  area: '.recharts-area-area',
  pie: '.recharts-pie-sector'
}
// 用户消息同样经过 AgentMarkdown（ConversationView.tsx:464），所以渲染面用例不需要真模型也能命中真实组件。
const articleSelector = 'article.ln-message.is-user'

async function renderCase(c, config, body, marker) {
  const browser = await openSessionPage(c, config.browserName ?? 'v-render', config)
  await sendMessage(c, body)
  await waitMessage(c, marker)
  return browser
}

// V01：Bar/Line/Area/Pie + 表格 + 指标卡，四类图都要真实 SVG 容器与非空 aria-label。
export async function V01(c) {
  guard(c)
  const config = requireConfig(c.options.v?.charts, ['endpoint', 'sessionEnv', 'message', 'marker'], 'v.charts')
  const expected = ['bar', 'line', 'area', 'pie']
  await renderCase(c, config, config.message, config.marker)
  const found = await probe(c, articleSelector)
  assert.ok(found.found, 'the sent message is not rendered as a real user article')
  await c.shots('charts')
  const charts = {}
  for (const type of expected) {
    const selector = config.selectors?.[type] ?? CHART_SELECTORS[type]
    const count = await c.browser.evaluate(`document.querySelectorAll(${quoted(`${articleSelector} ${selector}`)}).length`)
    const labelled = await c.browser.evaluate(`[...document.querySelectorAll(${quoted(`${articleSelector} [role="img"][aria-label]`)})].filter(node => node.querySelector(${quoted(selector)}) && node.querySelector('svg') && (node.getAttribute('aria-label') || '').trim().length > 0).length`)
    assert.ok(labelled > 0, `${type} needs its own labelled SVG container`)
    charts[type] = { selector, nodes: count }
    assert.ok(count > 0, `Missing product UI: ${type} chart did not render (no ${selector} inside the message)`)
    charts[type].labelled = labelled
  }
  assert.ok(charts.bar.labelled + charts.line.labelled + charts.area.labelled + charts.pie.labelled >= expected.length,
    'every chart needs a real [role=img][aria-label] container with an SVG inside')
  const tableSelector = config.tableSelector ?? `${articleSelector} [role="region"][aria-label="Markdown 表格"] table`
  const table = await c.browser.evaluate(`(() => { const node = document.querySelector(${quoted(tableSelector)}); if (!node) return null; const headers = [...node.querySelectorAll('th')].map(cell => (cell.innerText || '').trim()).filter(Boolean); return { headers, rows: node.querySelectorAll('tbody tr').length } })()`)
  assert.ok(table && table.headers.length >= 2 && table.rows >= 1, 'the table part must render real header cells and at least one row')
  const metricSelector = config.metric?.selector ?? `${articleSelector} .ln-openui-card [data-metric], ${articleSelector} [data-metric-card]`
  const metricText = await c.browser.evaluate(`(() => { const node = document.querySelector(${quoted(metricSelector)}); return node ? (node.innerText || '').trim() : '' })()`)
  assert.ok(metricText.length > 0, 'Missing product UI: metric card did not render (no metric indicator card found)')
  if (config.metric?.text) assert.ok(metricText.includes(config.metric.text), 'the metric card must show the configured value')
  await c.receipt('charts-table-metric', { types: charts, table, metric: { text: metricText.slice(0, 200) } })
}

// V02：Mermaid 必须是真 SVG；源码壳（AgentMermaid.tsx:12「图表暂时无法渲染，已保留源码。」）出现即 fail。
export async function V02(c) {
  guard(c)
  const config = requireConfig(c.options.v?.mermaid, ['endpoint', 'sessionEnv', 'message', 'marker'], 'v.mermaid')
  await renderCase(c, config, config.message, config.marker)
  const found = await probe(c, articleSelector)
  await c.shots('mermaid')
  const shell = await c.browser.evaluate(`(() => { const body = document.querySelector(${quoted(articleSelector)}); if (!body) return null; return { status: (document.querySelector('.ln-mermaid-status')?.innerText || ''), unavailable: (body.innerText || '').includes('图表暂时无法渲染') || (body.innerText || '').includes('已保留源码') } })()`)
  await c.receipt('mermaid-render', { shell, svg: found.svg, paths: found.paths })
  assert.ok(found.found, 'the sent message is not rendered as a real user article')
  assert.equal(shell?.unavailable, false, 'Mermaid still shows the no-render shell ("图表暂时无法渲染，已保留源码") instead of a diagram')
  const figure = await c.browser.evaluate(`(() => { const node = document.querySelector(${quoted(`${articleSelector} figure[aria-label="Mermaid 图表"]`)}); if (!node) return { found: false }; const svg = node.querySelector('svg'); return { found: true, svg: Boolean(svg), marks: svg ? svg.querySelectorAll('path, text, line, rect').length : 0 } })()`)
  assert.ok(figure.found && figure.svg, 'Missing product UI: no Figure(aria-label="Mermaid 图表") with a sanitized <svg> in the message')
  assert.ok(figure.marks >= 2, 'the Mermaid SVG is empty (no diagram marks)')
}

// V03：KaTeX 正文/行内都要真渲染，且不留原始分隔符、不落 .katex-error。
export async function V03(c) {
  guard(c)
  const config = requireConfig(c.options.v?.math, ['endpoint', 'sessionEnv', 'message', 'marker'], 'v.math')
  await renderCase(c, config, config.message, config.marker)
  const found = await probe(c, articleSelector)
  await c.shots('katex')
  assert.ok(found.found, 'the sent message is not rendered as a real user article')
  await c.receipt('katex-render', { katex: found.katex, katexError: found.katexError, rawDollar: /\$\$|\\\(|\\\[/.test(found.text) })
  assert.ok(found.katex >= 2, `Missing product UI: KaTeX did not render (found ${found.katex} .katex nodes, need inline + display)`)
  assert.equal(found.katexError, 0, 'KaTeX reported a formula error on the page')
  assert.ok(!/\$\$/.test(found.text), 'raw $$ delimiters are still visible, math was not rendered')
}

// V04：真模型绘图——等真实图片解码完成（naturalWidth>0），并核对图片响应是 200 image/*。
export async function V04(c) {
  guard(c)
  const config = requireConfig(c.options.v?.image, ['endpoint', 'sessionEnv', 'prompt', 'marker'], 'v.image')
  const browser = await openSessionPage(c, 'v-image', config)
  const images = []
  const imageFailures = []
  browser.on('Network.loadingFailed', ({ type, errorText }) => {
    if (type === 'Image') imageFailures.push({ errorText })
  })
  browser.on('Network.responseReceived', ({ response, type }) => {
    if (response && (type === 'Image' || /^image\//.test(response.mimeType ?? ''))) images.push({ status: response.status, mimeType: response.mimeType, fromCache: Boolean(response.fromDiskCache) })
  })
  await sendMessage(c, config.prompt)
  // waitMessage also accepts the USER prompt containing the marker; require an assistant reply.
  const assistantMarked = `[...document.querySelectorAll('article.ln-message.is-assistant')].some(node => (node.innerText || '').includes(${quoted(config.marker)}))`
  const assistantReady = await browser.wait(assistantMarked, Number(config.timeoutMs ?? 240000)).then(() => true).catch(() => false)
  const loaded = assistantReady
    ? await c.browser.wait(`(() => { const nodes = [...document.querySelectorAll('article.ln-message.is-assistant img')]; return nodes.some(image => image.complete && image.naturalWidth > 0 && image.src && !image.src.startsWith('data:image/gif')) })()`, Number(config.timeoutMs ?? 240000)).then(() => true).catch(() => false)
    : false
  const imageState = await browser.evaluate(`({ assistantCount: document.querySelectorAll('article.ln-message.is-assistant').length, imageNodes: document.querySelectorAll('article.ln-message.is-assistant img').length, imageErrors: document.querySelectorAll('article.ln-message.is-assistant .ln-agent-image-error').length, rejectedSources: document.querySelectorAll('article.ln-message.is-assistant .ln-markdown-image-note, article.ln-message.is-assistant .ln-agent-image-missing').length })`)
  await c.receipt('image-reply-state', { assistantReady, ...imageState, imageFailures, imageResponses: images })
  assert.ok(assistantReady, 'V04 no assistant reply carrying the configured marker; the user prompt is not completion evidence')
  await c.shots('generated-image', true)
  const rendered = await c.browser.evaluate(`(() => { const nodes = [...document.querySelectorAll('article.ln-message.is-assistant img')].filter(image => image.complete && image.naturalWidth > 0); return nodes.map(image => ({ width: image.naturalWidth, height: image.naturalHeight, source: image.currentSrc.slice(0, 120) })) })()`)
  const ok = images.filter(row => row.status === 200 && /^image\//.test(row.mimeType ?? ''))
  await c.receipt('image-generation', { loaded, rendered: rendered.map(row => ({ width: row.width, height: row.height })), imageResponses: ok.length, runtime: config.runtime ?? null })
  assert.ok(loaded, 'V04 no decoded assistant image; inspect assistant output, URL acceptance and browser loading failures before attributing a product UI defect')
  assert.ok(rendered.some(row => row.width >= 64 && row.height >= 64), 'the rendered image is a placeholder-sized picture, not a generated drawing')
  assert.ok(ok.length >= 1, 'no real 200 image/* response was observed for the generated picture')
}

// V05–V07 共用：打开成果浮层里指定文件名，断言真实预览结构。
async function generateOffice(c, config, extension) {
  requireConfig(config, ['prompt', 'agentSelector', 'workspaceRoot', 'relativePath'], `v.office.${extension}`)
  assert.ok(/[\u4e00-\u9fff]/.test(config.marker), 'Office marker must contain Chinese text')
  assert.ok(config.fileName.endsWith(`.${extension}`), 'Office filename extension mismatch')
  const browser = await openSessionPage(c, `v-office-${extension}`, config)
  await browser.wait(`!!document.querySelector(${quoted(config.agentSelector)})`, 30000)
  await browser.click(`document.querySelector(${quoted(config.agentSelector)})`)
  const chosen = await browser.evaluate(`document.querySelector(${quoted(config.agentSelector)}).outerHTML`)
  assert.match(chosen, /dsh/i, 'Office generation must select the DSH runtime')
  const existing = await browser.evaluate(`[...document.querySelectorAll('button.ln-artifact-card')].some(node => node.innerText.includes(${quoted(config.fileName)}))`)
  assert.equal(existing, false, 'Office output must be a fresh model-generated file, not an existing artifact')
  await sendMessage(c, config.prompt)
  await browser.wait(`[...document.querySelectorAll('button.ln-artifact-card')].some(node => node.innerText.includes(${quoted(config.fileName)}))`, Number(config.timeoutMs ?? 240000))
  await browser.wait('!document.querySelector("[aria-busy=true]")', 120000).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 1000))
  await c.receipt('office-generation', { runtime: 'dsh', fileName: config.fileName, prompt: config.prompt, freshArtifact: true })
}
async function openArtifact(c, config) {
  const name = requireConfig(config, ['endpoint', 'sessionEnv', 'fileName'], 'v.office').fileName
  const browser = await openSessionPage(c, 'v-artifacts', config)
  if (config.path) await browser.navigate(config.endpoint + config.path)
  const opened = await browser.wait(`(() => [...document.querySelectorAll('button.ln-artifact-card')].some(node => (node.innerText || '').includes(${quoted(name)})))`, 60000).then(() => true).catch(() => false)
  assert.ok(opened, `Missing product UI: artifact card for ${name} is not in the transcript`)
  await browser.click(`(() => [...document.querySelectorAll('button.ln-artifact-card')].find(node => (node.innerText || '').includes(${quoted(name)})))()`)
  await browser.wait('!!document.querySelector(".ln-artifact-dialog")', 30000)
  await browser.wait('!document.body.innerText.includes("正在读取正文")', 60000).catch(() => {})
  return browser
}

async function assertDownloadSha(c, config, label) {
  if (!config.sha256 && !(config.workspaceRoot && config.relativePath)) blocked('Download SHA requires sha256 or workspaceRoot + relativePath')
  const directory = join(c.out, 'downloads')
  const result = await downloadArtifact(c, directory, async () => {
    await c.browser.click('document.querySelector(".ln-artifact-dialog button[aria-label=\\"下载文件\\"], .ln-artifact-dialog button[aria-label=\\"下载原件\\"]")')
  })
  await c.terminalHash(result.path)
  if (config.sha256) assert.equal(result.sha256, config.sha256, `${label} downloaded bytes do not match the supplied sha256`)
  if (config.workspaceRoot && config.relativePath) {
    const original = await readFile(join(config.workspaceRoot, config.relativePath))
    assert.equal(result.sha256, sha256(original), `${label} downloaded bytes do not match the workspace file`)
  }
  await c.receipt(`${label}-download`, { sha256: result.sha256, size: result.size })
  return result
}

// V05：xlsx 在线预览（中文单元格 + 工作表名），下载 SHA 校验。
export async function V05(c) {
  guard(c)
  const config = requireConfig(c.options.v?.office?.xlsx, ['endpoint', 'sessionEnv', 'fileName', 'marker'], 'v.office.xlsx')
  await generateOffice(c, config, 'xlsx')
  await openArtifact(c, config)
  await c.browser.wait('!!document.querySelector(".ln-artifact-spreadsheet table")', 30000)
  const sheet = await c.browser.evaluate(`(() => { const root = document.querySelector('.ln-artifact-spreadsheet'); if (!root) return null; const cells = [...root.querySelectorAll('th, td')].map(cell => (cell.innerText || '').trim()); return { cells: cells.slice(0, 60), sheetLabel: (root.querySelector('.ln-artifact-spreadsheet-toolbar span')?.innerText || '').trim(), error: Boolean(document.querySelector('.ln-artifact-state[data-state=error]')) } })()`)
  await c.shots('xlsx-preview', true)
  await c.receipt('xlsx-preview', { sheetLabel: sheet?.sheetLabel, markerFound: (sheet?.cells ?? []).some(cell => cell.includes(config.marker)), error: sheet?.error })
  assert.ok(sheet && !sheet.error, 'xlsx preview reported an error state')
  assert.ok(sheet.cells.every(cell => !cell.includes('\uFFFD')), 'xlsx preview contains corrupt Chinese text')
  assert.ok((sheet.cells ?? []).some(cell => cell.includes(config.marker)), `xlsx preview does not show the Chinese marker ${config.marker}`)
  await assertDownloadSha(c, config, 'V05')
}

// V06：pptx 逐页预览；缺 LibreOffice 的说明壳不能当通过。
export async function V06(c) {
  guard(c)
  const config = requireConfig(c.options.v?.office?.pptx, ['endpoint', 'sessionEnv', 'fileName', 'marker'], 'v.office.pptx')
  await generateOffice(c, config, 'pptx')
  await openArtifact(c, config)
  await c.browser.wait('[...document.querySelectorAll(".ln-artifact-pptx img")].some(image => image.complete && image.naturalWidth > 0)', 60000)
  const state = await c.browser.evaluate(`(() => { const dependency = document.querySelector('.ln-artifact-state[data-state=unavailable][data-dependency]'); const root = document.querySelector('.ln-artifact-pptx'); if (!root) return { root: false, dependency: dependency ? (dependency.getAttribute('data-dependency') || 'unknown') : null }; const slides = [...root.querySelectorAll('figure')]; return { root: true, slides: slides.length, decoded: slides.filter(figure => { const image = figure.querySelector('img'); return image && image.complete && image.naturalWidth > 0 }).length, captions: slides.map(figure => (figure.querySelector('figcaption')?.innerText || '').trim()).slice(0, 20), marker: (root.innerText || '').includes(${quoted(config.marker)}) } })()`)
  await c.shots('pptx-preview', true)
  await c.receipt('pptx-preview', state)
  assert.equal(state.root, true, `Missing product UI: pptx slide preview absent (dependency state: ${state.dependency ?? 'none'})`)
  assert.ok(state.slides >= 1, 'pptx preview rendered no slide figures')
  assert.ok(state.decoded >= 1, 'pptx slides have no decoded JPEG (no real rendered page)')
  assert.equal(state.marker, true, 'pptx preview must expose the Chinese marker in accessible slide text')
  assert.ok(state.captions.every(caption => !caption.includes('\uFFFD')), 'pptx preview contains corrupt Chinese text')
  await assertDownloadSha(c, config, 'V06')
}

// V07：docx 在线预览中文正文；只有登记信息或二进制说明即 fail。
export async function V07(c) {
  guard(c)
  const config = requireConfig(c.options.v?.office?.docx, ['endpoint', 'sessionEnv', 'fileName', 'marker'], 'v.office.docx')
  await generateOffice(c, config, 'docx')
  await openArtifact(c, config)
  await c.browser.wait(
    '(() => { const d = document.querySelector(".ln-artifact-dialog"); if (!d) return false; if (d.querySelector(".ln-artifact-state[data-state=error], .ln-artifact-state[data-state=unavailable]")) return true; if (d.querySelector(".ln-artifact-state[data-state=reading]")) return false; if (d.querySelector(".ln-artifact-pdf")) return [...d.querySelectorAll(".ln-artifact-pdf-page-text")].some(el => (el.textContent || "").trim().length > 0); return (d.innerText || "").trim().length > 0 })()',
    60000
  )
  const body = await c.browser.evaluate(`(() => { const dialog = document.querySelector('.ln-artifact-dialog'); if (!dialog) return null; const state = dialog.querySelector('.ln-artifact-state[data-state]'); return { text: (dialog.innerText || '').slice(0, 6000), state: state ? (state.getAttribute('data-state') || '') + ':' + (state.innerText || '').slice(0, 120) : null, markdown: Boolean(dialog.querySelector('.ln-markdown')), pre: Boolean(dialog.querySelector('pre.ln-artifact-text')) } })()`)
  await c.shots('docx-preview', true)
  await c.receipt('docx-preview', { state: body?.state, markdown: body?.markdown, pre: body?.pre, markerFound: (body?.text ?? '').includes(config.marker) })
  assert.ok(body, 'artifact dialog disappeared before asserting the docx body')
  assert.ok(!body.text.includes('\uFFFD'), 'docx preview contains corrupt Chinese text')
  assert.ok((body.text ?? '').includes(config.marker), `Missing product UI: docx body does not show the Chinese marker ${config.marker} (state: ${body.state ?? 'none'})`)
  await assertDownloadSha(c, config, 'V07')
}

// V08：把配置的 .canvas.tsx 用配置的离线命令编译成单文件 HTML，再在真浏览器里点交互；
// 编译/交互任一失败都是 fail，命令缺失是 unrun（绝不内置一条猜想命令）。
export async function V08(c) {
  guard(c)
  const config = c.options.v?.canvas
  if (!config || typeof config !== 'object') blocked('Supply v.canvas {file, command, args, outHtml, interaction:{selector, expect}}')
  const missing = ['file', 'command', 'outHtml'].filter(key => typeof config[key] !== 'string' || !config[key].trim())
  if (missing.length) blocked(`v.canvas requires non-empty ${missing.join(', ')}`)
  if (!Array.isArray(config.args)) blocked('v.canvas.args must be an array (placeholders {file} {out} are substituted, nothing is guessed)')
  if (!config.interaction || typeof config.interaction.selector !== 'string' || typeof config.interaction.expect !== 'string')
    blocked('v.canvas.interaction requires {selector, expect}')
  assert.match(config.file, /\.canvas\.tsx$/, 'Canvas input must be a .canvas.tsx source')
  const outHtml = config.outHtml.startsWith('/') ? config.outHtml : join(c.out, config.outHtml)
  const args = config.args.map(value => String(value).replaceAll('{file}', config.file).replaceAll('{out}', outHtml))
  const compiled = await c.terminalCommand(config.command, args, 'CANVAS-COMPILE', { cwd: config.cwd ?? c.cwd, allowNonzero: true })
  const log = await readFile(compiled.logPath, 'utf8')
  await c.terminalScreenshot([compiled.logPath], 'canvas-compile')
  assert.equal(compiled.exitCode, 0, 'the configured offline canvas compiler failed')
  const html = await readFile(outHtml, 'utf8').catch(() => null)
  assert.ok(html && html.length > 0, 'the compiler produced no single-file HTML')
  const external = [...html.matchAll(/<(?:script|link)\b[^>]*(?:src|href)="([^"]+)"/gi)].map(match => match[1]).filter(url => !/^(data:|#|about:)/i.test(url))
  await c.receipt('canvas-compile', { command: config.command, exitCode: compiled.exitCode, bytes: html.length, external, logLines: log.split('\n').filter(Boolean).length })
  assert.deepEqual(external, [], 'the compiled canvas still references external files, it is not a single-file HTML')
  const browser = await c.newBrowser('v-canvas')
  c.browser = browser
  const errors = []
  browser.on('Runtime.exceptionThrown', ({ exceptionDetails }) => errors.push(text(exceptionDetails?.text || exceptionDetails?.exception?.description).slice(0, 200)))
  await browser.navigate('file://' + outHtml)
  await browser.wait('!!document.body && document.body.children.length > 0', 30000)
  const before = await browser.evaluate('document.body.innerText')
  assert.ok(!before.includes(config.interaction.expect), 'Canvas expected result was already present before interaction')
  await browser.wait(`!!document.querySelector(${quoted(config.interaction.selector)})`, 30000)
  await browser.click(`document.querySelector(${quoted(config.interaction.selector)})`)
  const changed = await browser.wait(`(document.body.innerText || '').includes(${quoted(config.interaction.expect)})`, 15000).then(() => true).catch(() => false)
  await c.shots('canvas-interaction')
  await c.receipt('canvas-interaction', { selector: config.interaction.selector, expect: config.interaction.expect, changed, consoleErrors: errors.length })
  assert.equal(errors.length, 0, 'the compiled canvas threw a runtime exception')
  assert.ok(before !== undefined, 'canvas page rendered no text (nothing to interact with)')
  assert.ok(changed, 'clicking the canvas control did not produce the configured result in the real browser')
}

// V09：公开分享可被匿名读取；撤销后同一个链接必须立刻 404（V 合同口径），并落到失效页。
export async function V09(c) {
  guard(c)
  const config = requireConfig(c.options.v?.share, ['endpoint', 'sessionEnv', 'fileName', 'title'], 'v.share')
  const browser = await openArtifact(c, config)
  const shareButton = await browser.wait('(() => [...document.querySelectorAll("button")].some(node => (node.getAttribute("aria-label") || "").includes("分享成果") || (node.textContent || "").trim() === "分享"))()', 30000).then(() => true).catch(() => false)
  assert.ok(shareButton, 'Missing product UI: the artifact overlay has no 分享 entry')
  await browser.click(`(() => [...document.querySelectorAll('button')].find(node => (node.getAttribute('aria-label') || '').includes('分享成果') || (node.textContent || '').trim() === '分享'))()`)
  await browser.wait('!!document.querySelector("[data-testid=share-create]")', 30000)
  await browser.click('document.querySelector("[data-testid=share-create]")')
  await browser.wait('!!document.querySelector("[data-testid=share-link]")', 30000)
  const link = await browser.evaluate('document.querySelector("[data-testid=share-link]").value || document.querySelector("[data-testid=share-link]").textContent')
  const path = String(link ?? '').replace(config.endpoint, '').trim()
  await c.receipt('share-created', { path: path.replace(/lo_[0-9a-f]{32}/, 'lo_[redacted]'), shape: /\/s\/lo_[0-9a-f]{32}$/.test(path) })
  assert.match(path, /\/s\/lo_[0-9a-f]{32}$/, 'the created share link is not a /s/lo_<32 hex> public link')
  const token = path.split('/s/')[1]
  c.secrets.push(token)
  const guest = await c.newBrowser('v-share-guest')
  const savedBrowser = c.browser
  c.browser = guest
  try {
    const live = (await fetch(config.endpoint + path, { cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(30000) })).status
    await guest.navigate(config.endpoint + path)
    await guest.wait('!!document.querySelector("[data-testid=public-share]")', 30000)
    const liveText = await guest.evaluate('document.body.innerText')
    await c.shots('share-public', true)
    await c.receipt('share-live', { status: live, titleVisible: liveText.includes(config.title) })
    assert.equal(live, 200, 'the public share link is not readable anonymously')
    assert.ok(liveText.includes(config.title), 'the public share page does not show the shared title')
  } finally { c.browser = savedBrowser }
  await browser.wait('!!document.querySelector("[data-testid=share-stop]")', 15000)
  await browser.click('document.querySelector("[data-testid=share-stop]")')
  await browser.wait('!!document.querySelector("[data-testid=share-stopped]")', 30000)
  c.browser = guest
  try {
    // 撤销后第一次请求就是证据：不允许等待、重试或缓存命中后被当作仍在线。
    const revoked = (await fetch(config.endpoint + path, { cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(30000) })).status
    await guest.navigate(config.endpoint + path)
    await guest.wait('!!document.querySelector("[data-testid=public-share-unavailable]")', 30000)
    await c.shots('share-revoked', true)
    await c.receipt('share-revoked', { status: revoked, expected: 404, unavailablePage: true })
    assert.equal(revoked, 404, `revoked share link must answer 404 immediately (actual ${revoked}; the product currently answers 410 share_unavailable)`)
  } finally { c.browser = savedBrowser }
}

export const casesV = { V01, V02, V03, V04, V05, V06, V07, V08, V09 }
