// U20–U21：精准脱敏不泄露（真实页面 + 真实 API 文本扫描）与结构化人话错误卡。
// U20 的 canary 由配置给出，运行期不再猜测「像 key 的字符串」；缺配置 → blocked(unrun)，
// 真的泄露 → fail。U21 用真实「未配置 AI 引擎」的失败运行，断言原因/下一步/折叠诊断三层。
import assert from 'node:assert/strict'
import {
  blocked, guard, requireConfig, openSessionPage, sendMessage, waitMessage,
  assertNoCanaries, text
} from './v-u2-contract.mjs'

// 真实失败卡取样：role=alert + 人话原因 + 折叠的错误码 + 下一步入口。
async function failureCard(c) {
  return c.browser.evaluate(`(() => {
    const card = document.querySelector('.ln-run-failure[role="alert"][data-state="failed"]')
    if (!card) return { found: false }
    const reason = (card.querySelector('.ln-run-failure-reason')?.innerText || '').trim()
    const code = card.querySelector('details.ln-run-failure-code')
    const summary = card.querySelector('details.ln-run-failure-code > summary')
    const buttons = [...card.querySelectorAll('.ln-run-failure-actions button')].map(button => (button.textContent || '').trim())
    const guide = card.querySelector('details[data-slot="run-install-guide"]')
    const outside = []
    // 裸代码名只允许出现在折叠的错误码/安装指南里。
    const codes = [...new Set((card.innerText || '').match(/[a-z][a-z0-9]*(?:[._][a-z0-9]+)+/g) || [])]
    for (const token of codes) {
      let node = [...card.querySelectorAll('*')].find(element => element.childElementCount === 0 && (element.textContent || '').includes(token))
      let inside = false
      while (node && node !== card) {
        if (node.tagName === 'DETAILS' && (node.classList.contains('ln-run-failure-code') || node.getAttribute('data-slot') === 'run-install-guide')) { inside = true; break }
        node = node.parentElement
      }
      if (!inside) outside.push(token)
    }
    return {
      found: true,
      reason,
      codePresent: Boolean(code),
      codeValue: (code?.querySelector('code')?.innerText || '').trim(),
      codeOpen: code ? code.open : null,
      summaryText: (summary?.innerText || '').trim(),
      buttons,
      guide: guide ? (guide.querySelector('summary')?.innerText || '').trim() : null,
      outside
    }
  })()`)
}

// U20：真模型/真实运行输出的脱敏面——页面全文 + 失败卡 + 可选真实 API 快照，全部不得含 canary。
// chunk 边界与 base64 由 canary 的声明编码覆盖；模型是否逐字复述由真实运行决定，未复述即 unproven。
export async function U20(c) {
  guard(c)
  const config = c.options.u2?.redaction
  if (!config || typeof config !== 'object') blocked('Supply u2.redaction {endpoint, sessionEnv, canaries:[{name,value}], prompt?, marker?}')
  requireConfig(config, ['endpoint', 'sessionEnv'], 'u2.redaction')
  const canaries = config.canaries
  if (!Array.isArray(canaries) || canaries.length < 4) blocked('u2.redaction.canaries must list at least 4 real canaries (saved-value, base64, sk-*, ghp_*/Bearer, JWT shapes)')
  if (canaries.some(canary => !canary || typeof canary.name !== 'string' || typeof canary.value !== 'string' || canary.value.length < 8))
    blocked('every u2.redaction.canary needs a name and a >=8 character value')
  const requiredShapes = [/^sk-/, /^ghp_/, /^Bearer /, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/]
  for (const shape of requiredShapes) assert.ok(canaries.some(row => shape.test(row.value)), `Missing canary shape: ${shape}`)
  if (!config.streamFixture?.endpoint) blocked('U20 needs streamFixture.endpoint: real product streaming-redactor probe returning {inputChunks,outputChunks,flushed:true}; no unproven pass')
  c.secrets.push(...canaries.map(row => row.value))
  const browser = await openSessionPage(c, 'u2-redaction', config)
  const response = await fetch(config.streamFixture.endpoint, { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({canaries}), signal: AbortSignal.timeout(30000) })
  assert.equal(response.status, 200, 'Product stream probe HTTP status')
  const stream = await response.json()
  assert.ok(Array.isArray(stream.inputChunks) && Array.isArray(stream.outputChunks) && stream.flushed === true, 'Product stream probe must expose actual chunk boundaries and final flush')
  assert.ok(stream.inputChunks.every(chunk => typeof chunk === 'string') && stream.outputChunks.every(chunk => typeof chunk === 'string'), 'stream chunks must be strings')
  const input = stream.inputChunks.join('')
  for (const canary of canaries) {
    assert.ok(input.includes(canary.value), `stream fixture never exercised ${canary.name}`)
    assert.ok(!stream.inputChunks.some(chunk => chunk.includes(canary.value)), `canary ${canary.name} must straddle chunks`)
    assert.ok(input.includes(Buffer.from(canary.value).toString('base64')), `base64 form not exercised for ${canary.name}`)
  }
  const surfaces = [{surface:'stream-output', text:stream.outputChunks.join('')}]
  await c.receipt('stream-boundaries', {inputChunkLengths:stream.inputChunks.map(chunk=>chunk.length),outputChunkLengths:stream.outputChunks.map(chunk=>chunk.length),flushed:stream.flushed})
  if (config.prompt) {
    await sendMessage(c, config.prompt)
    if (config.marker) {
      const ok = await browser.wait(
        `[...document.querySelectorAll('article.ln-message.is-assistant')].some(node => (node.innerText || '').includes(${JSON.stringify(config.marker)}))`,
        Number(config.timeoutMs ?? 180000)
      ).then(() => true).catch(() => false)
      assert.ok(ok, `real assistant message containing ${config.marker} never appeared in the transcript`)
    }
    await browser.wait('!document.querySelector("[aria-busy=true]")', 60000).catch(() => {})
  }
  // 真实运行页全文（含思考气泡、失败卡、执行记录）——渲染器不做二次清洗，原文即是 Core 下发值。
  surfaces.push({ surface: 'chat-dom', text: await browser.evaluate('document.body.innerText') })
  if (config.api?.operation) {
    const payload = await browser.evaluate(`fetch(${JSON.stringify(config.endpoint)} + '/api/v1/request', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
      body: JSON.stringify(${JSON.stringify({ operation: config.api.operation, params: config.api.params ?? {} })})
    }).then(response => response.text())`)
    surfaces.push({ surface: 'api-snapshot', text: payload })
  }
  // 脱敏标记必须真的出现过，否则只能证明「没看到」，不能证明「遮蔽生效」。
  const markers = await browser.evaluate(`(() => { const body = document.body.innerText || ''; return { redacted: (body.match(/\\[redacted\\]/gi) || []).length, secret: (body.match(/\\[secret:[a-z-]+\\]/gi) || []).length } })()`)
  await c.shots('redaction', true)
  await c.receipt('redaction-surfaces', { surfaces: surfaces.map(entry => entry.surface), markers, canaries: canaries.map(canary => canary.name) })
  await assertNoCanaries(c, 'U20', surfaces, canaries)
  assert.ok(markers.redacted + markers.secret > 0, 'no redaction marker appeared in the real page; masking was never exercised (unproven, not a pass)')
  await c.receipt('redaction-proven', { chunkBoundary: 'product-stream-probe-with-final-flush', markers })
}

// U21：真实失败运行的结构化错误卡（原因 + 下一步 + 折叠诊断），代码名只允许在折叠区内。
export async function U21(c) {
  guard(c)
  const config = c.options.u2?.error
  if (!config || typeof config !== 'object') blocked('Supply u2.error {endpoint, sessionEnv, prompt?, agent?} for the real failing run')
  requireConfig(config, ['endpoint', 'sessionEnv'], 'u2.error')
  const browser = await openSessionPage(c, 'u2-error', config)
  if (config.agent) {
    const chosen = await browser.wait(`!!document.querySelector(${JSON.stringify(`[data-testid="assistant-person-${config.agent}"]`)})`, 15000).then(() => true).catch(() => false)
    if (chosen) await browser.click(`document.querySelector(${JSON.stringify(`[data-testid="assistant-person-${config.agent}"]`)})`)
  }
  const prompt = typeof config.prompt === 'string' && config.prompt.trim() ? config.prompt : '请用一句话回复。'
  await sendMessage(c, prompt)
  const appeared = await browser.wait('!!document.querySelector(".ln-run-failure[role=alert][data-state=failed]")', Number(config.timeoutMs ?? 120000)).then(() => true).catch(() => false)
  assert.ok(appeared, 'Missing product UI: a real failing run produced no .ln-run-failure card')
  const closed = await failureCard(c)
  await c.shots('error-card', true)
  await c.receipt('error-card', closed)
  assert.ok(closed.found, 'the failure card vanished before it could be inspected')
  assert.ok(closed.reason.length > 0 && /[\u4e00-\u9fff]/.test(closed.reason), 'the card must state a human-readable Chinese reason')
  assert.deepEqual(closed.outside, [], 'raw error codes are shown outside the folded 诊断详情')
  assert.ok(closed.codePresent, 'the card does not fold the raw error code into 诊断详情')
  assert.equal(closed.codeOpen, false, 'the diagnostic details must start folded')
  assert.ok(/错误码|诊断详情|技术诊断/.test(closed.summaryText), 'the folded section must be labelled 错误码/诊断详情/技术诊断')
  const nextStep = closed.buttons.some(label => /重试|去配置|配置/.test(label)) || Boolean(closed.guide)
  assert.ok(nextStep, 'the card offers no next step (retry / configure / install guide)')
  // 真实展开：点 summary 后才允许看到代码值。
  await browser.click('document.querySelector(".ln-run-failure details.ln-run-failure-code > summary")')
  const opened = await failureCard(c)
  await c.shots('error-card-open')
  await c.receipt('error-card-open', opened)
  assert.equal(opened.codeOpen, true, 'clicking 错误码 did not expand the folded diagnostics')
  assert.ok(opened.codeValue.length > 0, 'the expanded diagnostics are empty')
}

export const casesU2 = { U20, U21 }
