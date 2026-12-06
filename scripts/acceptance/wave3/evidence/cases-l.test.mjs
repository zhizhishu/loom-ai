import test from 'node:test'
import assert from 'node:assert/strict'
import {
  L_CASES, casesL, L11, openRoom, lRoomButton, lRoomSelected, L_MASK_SELECTORS, SHARE_PATH_PATTERN,
  parseSharePath, parseShareUrl, validateExpiryDays, parseResponseHeaders,
  assertFrameHeaders, assertGuestIsolation, redactShareToken, expirySql,
  insidePath, readCreationShare, validateShareSource, L04_PROBE_PORT,
  L13_READY_SELECTOR, assertPublicShareReady, withLaunchCleanup, l10SharePrompt,
  L13_OLD_SCHEMAS, L13_BASELINE, assertL13FreshBaseline, assertL13OldDataRefused
} from './cases-l.mjs'

const TOKEN = `lo_${'a'.repeat(32)}`
const PATH = `/s/${TOKEN}`

test('all thirteen L hooks are named real functions and fail closed without a context', async () => {
  assert.deepEqual(L_CASES, ['L01', 'L02', 'L03', 'L04', 'L05', 'L06', 'L07', 'L08', 'L09', 'L10', 'L11', 'L12', 'L13'])
  for (const id of L_CASES) {
    assert.equal(typeof casesL[id], 'function')
    assert.equal(casesL[id].name, id)
    await assert.rejects(casesL[id]({}), error => error?.blocked === true)
    await assert.rejects(casesL[id]({ options: {}, secrets: [] }), error => error?.blocked === true)
  }
})

test('L13 ready selector rejects loading/empty and accepts real metadata-matched content', () => {
  assert.equal(L13_READY_SELECTOR, '[data-testid=public-share] .public-share-content')
  const good = { ready: true, heading: '我的成果', text: '正文内容', hasFrame: false, entries: 0, metadataTitle: '我的成果' }
  assert.deepEqual(assertPublicShareReady(good), good)
  assert.equal(assertPublicShareReady({ ...good, metadataTitle: '', heading: '分享的内容' }).heading, '分享的内容')
  assert.equal(assertPublicShareReady({ ...good, text: '', hasFrame: true }).hasFrame, true)
  assert.equal(assertPublicShareReady({ ...good, text: '', entries: 2 }).entries, 2)
  assert.throws(() => assertPublicShareReady({ ...good, ready: false }), /not ready/)
  assert.throws(() => assertPublicShareReady({ ...good, text: '这份分享没有可显示的内容。' }), /placeholder/)
  assert.throws(() => assertPublicShareReady({ ...good, text: '', hasFrame: false, entries: 0 }), /empty/)
  assert.throws(() => assertPublicShareReady({ ...good, heading: '别的标题' }), /title/)
})

test('L13 launch cleanup closes a failed readiness/web-start child and keeps cleanup failure visible', async () => {
  const events = []
  const okChild = { close: async () => { events.push('close-ok') } }
  assert.equal(await withLaunchCleanup(okChild, async () => 'ready'), 'ready')
  assert.deepEqual(events, [])
  const failure = Error('Host readiness failed')
  const failedChild = { close: async () => { events.push('close-failed-launch') } }
  await assert.rejects(withLaunchCleanup(failedChild, async () => { throw failure }), error => error === failure)
  assert.deepEqual(events, ['close-failed-launch'])
  let killed = false
  const brokenChild = { close: async () => { throw Error('close failed') }, child: { kill: () => { killed = true } } }
  await assert.rejects(withLaunchCleanup(brokenChild, async () => { throw failure }), error => /failed launch cleanup: close failed/.test(error.message))
  assert.equal(killed, true)
})

test('L11 non-empty happy path captures A create, replays as B and keeps A active', async () => {
  const token = `lo_${'b'.repeat(32)}`
  const path = `/s/${token}`
  const created = { url: `http://127.0.0.1:43111${path}`, path, token }
  const row = { id: 'share-a', title: 'report.pdf', kind: 'copy', createdAt: '2026-12-03T00:00:00Z', expiresAt: '2026-12-10T00:00:00Z', revokedAt: null }
  let emit = null
  const receipts = [], terminal = []
  let listCalls = 0
  let fetchCall = null
  const c = {
    options: {}, secrets: [],
    fixture: { origin: 'http://127.0.0.1:43111' },
    browser: { on: (method, listener) => { if (method === 'Network.requestWillBeSent') emit = listener; return () => {} }, evaluate: async () => false },
    receipt: async (name, data) => receipts.push({ name, data }),
    terminalStatus: async (...args) => terminal.push(args)
  }
  const runtime = {
    ensureA: async () => 'a-token',
    openAttachmentShare: async () => 'report.pdf',
    createShareViaDialog: async () => {
      emit({ request: { method: 'POST', url: 'http://127.0.0.1:43111/api/v1/shares', postData: JSON.stringify({ source: { kind: 'attachment', threadId: 'thread-a', locator: { owner: 'message' } }, expiresInDays: 7 }) } })
      return created
    },
    listShares: async () => { listCalls += 1; return [row] },
    closeDialog: async () => {},
    ensureB: async () => 'b-token',
    fetch: async (url, init) => { fetchCall = { url, init }; return { status: 403 } }
  }
  const result = await L11(c, runtime)
  assert.equal(result.status, 403)
  assert.equal(result.created.token, token)
  assert.equal(c.lShare.id, 'share-a')
  assert.equal(c.lShare.token, token)
  assert.equal(fetchCall.url, 'http://127.0.0.1:43111/api/v1/shares')
  assert.equal(fetchCall.init.headers.authorization, 'Bearer b-token')
  assert.equal(JSON.parse(fetchCall.init.body).source.kind, 'attachment')
  assert.equal(listCalls, 2)
  assert.equal(receipts.at(-1).name, 'foreign-share-rejected')
  assert.equal(receipts.at(-1).data.aShareStillActive, true)
  assert.equal(terminal.at(-1)[1], 403)
})

test('L room opening presses the real sidebar button and waits for the proven switch (L10 uses it)', async () => {
  // Sidebar.tsx:105-110: the row DIV has no click handler; only the nested button selects.
  const button = lRoomButton('验收房间 A')
  assert.ok(button.includes('button.ln-conversation-main'))
  assert.equal(button.includes('ln-conversation-row'), false, 'the handler-less row DIV is never the target')
  assert.ok(lRoomSelected('验收房间 A').includes('button.ln-conversation-main[aria-current="page"]'))
  const calls = []
  const c = { fixture: { origin: 'http://127.0.0.1:43111' }, browser: {
    async navigate(url) { calls.push({ kind: 'navigate', value: url }) },
    async wait(expression, timeoutMs) { calls.push({ kind: 'wait', value: expression, timeoutMs }); return true },
    async click(expression) { calls.push({ kind: 'click', value: expression }) }
  } }
  await openRoom(c, '验收房间 A')
  assert.deepEqual(calls.map(call => call.kind), ['navigate', 'wait', 'click', 'wait'], 'row wait -> real button click -> proven selection')
  assert.equal(calls[0].value, 'http://127.0.0.1:43111/')
  assert.ok(calls[1].value.includes('button.ln-conversation-main') && calls[1].timeoutMs === 20000)
  assert.ok(calls[2].value.includes('button.ln-conversation-main'), 'the click target is the select button')
  assert.ok(calls[3].value.includes('aria-current="page"') && calls[3].value.includes('.ln-composer textarea'), 'the switch is proven before any send')
})

test('share path and URL stay on the exact w3-s /s/lo_ shape', () => {
  assert.match(PATH, SHARE_PATH_PATTERN)
  assert.deepEqual(parseSharePath(PATH), { path: PATH, token: TOKEN })
  assert.throws(() => parseSharePath(`/s/lo_${'A'.repeat(32)}`), /share path/)
  assert.throws(() => parseSharePath(`/s/lo_${'a'.repeat(31)}`), /share path/)
  assert.throws(() => parseSharePath(`/s/mks_${'a'.repeat(32)}`), /share path/)
  assert.throws(() => parseSharePath(`/share/lo_${'a'.repeat(32)}`), /share path/)
  const parsed = parseShareUrl(`http://127.0.0.1:43111${PATH}`)
  assert.equal(parsed.path, PATH)
  assert.equal(parsed.token, TOKEN)
  assert.equal(parsed.origin, 'http://127.0.0.1:43111')
  assert.throws(() => parseShareUrl(`ftp://example.test${PATH}`), /http/)
})

test('S1 creation URL is a relative /s/<token> path and resolves against the Host origin', () => {
  const relative = readCreationShare({ share: {}, url: PATH }, 'http://127.0.0.1:43111')
  assert.equal(relative.path, PATH)
  assert.equal(relative.token, TOKEN)
  assert.equal(relative.url, `http://127.0.0.1:43111${PATH}`)
  const absolute = readCreationShare({ share: {}, url: `http://127.0.0.1:43111${PATH}` }, 'http://127.0.0.1:43111')
  assert.equal(absolute.token, TOKEN)
  assert.throws(() => readCreationShare({ share: {}, url: '/s/lo_short' }, 'http://127.0.0.1:43111'))
})

test('S2 share sources accept OpenFilePreviewRequest kinds and validate artifact shape', () => {
  assert.deepEqual(validateShareSource({ kind: 'artifact', missionId: 'm', artifactId: 'a' }), { kind: 'artifact', missionId: 'm', artifactId: 'a' })
  assert.deepEqual(validateShareSource({ kind: 'attachment', threadId: 't', locator: { owner: 'message' } }), { kind: 'attachment', threadId: 't', locator: { owner: 'message' } })
  assert.deepEqual(validateShareSource({ kind: 'camp_workspace', threadId: 't', rawReference: 'dir/' }), { kind: 'camp_workspace', threadId: 't', rawReference: 'dir/' })
  assert.deepEqual(validateShareSource({ kind: 'child_of_handle', parentHandleId: 'h', rawReference: 'x' }), { kind: 'child_of_handle', parentHandleId: 'h', rawReference: 'x' })
  assert.throws(() => validateShareSource(null))
  assert.throws(() => validateShareSource({ kind: '' }))
  assert.throws(() => validateShareSource({ kind: 'artifact', missionId: 'm' }))
})

test('L04 probe uses an allowed loopback port, never port 1', () => {
  assert.equal(L04_PROBE_PORT, 18765)
  assert.notEqual(L04_PROBE_PORT, 1)
})

test('expiry accepts exactly 1/7/30 days or never', () => {
  assert.equal(validateExpiryDays(null), null)
  for (const days of [1, 7, 30]) assert.equal(validateExpiryDays(days), days)
  for (const bad of [0, 2, 14, 31, 365, '7', undefined, 1.5]) assert.throws(() => validateExpiryDays(bad))
})

test('curl header blocks parse and the public frame policy is exact', () => {
  const csp = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'"
  const text = `HTTP/1.1 302 Found\r\nlocation: /elsewhere\r\n\r\nHTTP/1.1 200 OK\r\nContent-Security-Policy: ${csp}\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nCache-Control: no-store\r\n\r\n`
  const parsed = parseResponseHeaders(text)
  assert.equal(parsed.status, 200)
  assert.equal(parsed.headers['x-content-type-options'], 'nosniff')
  assert.equal(assertFrameHeaders(parsed.headers).connectSrc, 'none')
  assert.throws(() => assertFrameHeaders({ ...parsed.headers, 'content-security-policy': csp.replace("connect-src 'none'; ", '') }), /connect-src/)
  assert.throws(() => assertFrameHeaders({ ...parsed.headers, 'content-security-policy': `${csp} allow-same-origin` }), /allow-same-origin/)
  assert.throws(() => assertFrameHeaders({ ...parsed.headers, 'content-security-policy': csp.replace("form-action 'none'; ", '') }), /form-action/)
  assert.throws(() => parseResponseHeaders('not an http response'))
  const ptyText = `HTTP/1.1 200 OK\n\ncontent-type: application/json\n\ncache-control: no-store\n\nx-content-type-options: nosniff\n\nreferrer-policy: no-referrer\n\ncontent-security-policy: ${csp}\n\n{"ok":true}`
  const ptyParsed = parseResponseHeaders(ptyText)
  assert.equal(ptyParsed.status, 200)
  assert.equal(ptyParsed.headers['cache-control'], 'no-store')
  assert.equal(assertFrameHeaders(ptyParsed.headers).connectSrc, 'none')
})

test('guest isolation only accepts a fresh profile with no auth material', () => {
  const good = {
    cookies: [], cookie: '', databases: [], sessionRecord: null, authShell: false, loginPage: false,
    localStorageKeys: ['loom-language'], sessionStorageKeys: [],
    publicRequests: [{ path: `/api/v1/shares/public/${TOKEN}`, headers: { referer: 'http://127.0.0.1:1/' }, associatedCookies: 0 }]
  }
  assert.deepEqual(assertGuestIsolation(good), good)
  for (const bad of [
    { ...good, cookies: [{ name: 'session' }] },
    { ...good, cookie: 'a=b' },
    { ...good, databases: ['rovai-web-auth-v1'] },
    { ...good, sessionRecord: 'token' },
    { ...good, authShell: true },
    { ...good, loginPage: true },
    { ...good, localStorageKeys: ['auth-token'] },
    { ...good, publicRequests: [{ path: '/api/v1/shares/public/x', headers: { Authorization: 'Bearer x' }, associatedCookies: 0 }] },
    { ...good, publicRequests: [{ path: '/api/v1/shares/public/x', headers: {}, associatedCookies: 1 }] }
  ]) assert.throws(() => assertGuestIsolation(bad))
})

test('share links are redacted before console/receipt evidence', () => {
  assert.equal(redactShareToken(`opened http://127.0.0.1:1${PATH}`, TOKEN), 'opened http://127.0.0.1:1/s/lo_[redacted]')
  assert.equal(redactShareToken(`no link ${PATH}`, TOKEN), 'no link /s/lo_[redacted]')
})

test('expiry SQL is a single shaped statement and cannot be injected', () => {
  assert.equal(expirySql('share_1'), "UPDATE share SET expires_at='2000-01-01T00:00:00Z' WHERE id='share_1'")
  assert.equal(expirySql('a-b_c'), "UPDATE share SET expires_at='2000-01-01T00:00:00Z' WHERE id='a-b_c'")
  for (const bad of ["x' OR 1=1 --", 'x; DROP TABLE share', '', 'a'.repeat(65)]) assert.throws(() => expirySql(bad))
  assert.throws(() => expirySql('share_1', "2000-01-01T00:00:00Z' OR 1=1 --"), /timestamp/)
})

test('L13 fresh baseline is 189 with exactly one 245 receipt and the share table', () => {
  assert.deepEqual(L13_OLD_SCHEMAS, ['187', '188'])
  assert.deepEqual(L13_BASELINE, { projectionSchema: '189', migration: '245' })
  const good = { marker: '189', receipts: ['245'], shareTable: '1', shareRows: '0' }
  assert.deepEqual(assertL13FreshBaseline(good), good)
  assert.equal(assertL13FreshBaseline({ ...good, marker: ' 189\n' }).marker, ' 189\n')
  for (const bad of [null, {}, { ...good, marker: '188' }, { ...good, marker: 'nothing' },
    { ...good, receipts: [] }, { ...good, receipts: ['244', '245'] }, { ...good, receipts: ['244'] },
    { ...good, receipts: [244] }, { ...good, shareTable: '0' }, { ...good, shareTable: 'yes' }]) {
    assert.throws(() => assertL13FreshBaseline(bad), /projection schema 189|receipt|share table/)
  }
})

test('L13 refuses old 187/188 data instead of upgrading it, byte for byte', () => {
  const good = { ready: false, exitCode: 1, markerBefore: '187', markerAfter: '187',
    shareTableBefore: '0', shareTable: '0', backupDirectories: 0,
    databaseHashBefore: 'a'.repeat(64), databaseHashAfter: 'a'.repeat(64),
    refusal: 'Core authority is unavailable: {"kind":"core_startup","status":"blocked","error":{"code":"authority_legacy_upgrade_unsupported","message":"Move the old data directory aside and reinstall into a new, empty directory."}}' }
  assert.deepEqual(assertL13OldDataRefused(good), good)
  // The alternative admission code and the localized reinstall sentence are accepted.
  const localized = { ...good, refusal: 'authority_database_version_unsupported 不支持旧库升级，请使用全新数据目录重装。' }
  assert.equal(assertL13OldDataRefused(localized).ready, false)
  // A 188 fixture may already carry its own share table; the refusal must not change it.
  const withShares = { ...good, markerBefore: '188', markerAfter: '188', shareTableBefore: '1', shareTable: '1' }
  assert.equal(assertL13OldDataRefused(withShares).shareTable, '1')
  for (const bad of [
    { ...good, ready: true },
    { ...good, exitCode: 0 },
    { ...good, exitCode: null },
    { ...good, markerAfter: '189' },
    { ...good, markerAfter: '186' },
    { ...good, markerAfter: '188' },
    { ...good, shareTable: '1' },
    { ...good, markerBefore: '188', markerAfter: '188', shareTable: '1' },
    { ...good, backupDirectories: 1 },
    { ...good, databaseHashAfter: 'b'.repeat(64) },
    { ...good, databaseHashBefore: '' },
    { ...good, refusal: '   ' },
    { ...good, refusal: undefined },
    // A missing library, bad arguments or a crash is not a refusal.
    { ...good, refusal: 'Error: cannot open shared object file: libsqlite3.so' },
    { ...good, refusal: 'the following required arguments were not provided: --data-dir' },
    { ...good, refusal: 'error: unrecognized subcommand' },
    // The machine code alone is not enough: the owner must be told to reinstall.
    { ...good, refusal: 'authority_legacy_upgrade_unsupported' }
  ]) assert.throws(() => assertL13OldDataRefused(bad),
    /refuse old data|zero when it refuses|187 or 188|changed the old projection|share table|upgrade backup|bytes unchanged|not a silent stop|machine code|reinstall into a new data directory/)
  assert.equal(insidePath('/tmp/loom-evidence/repo-l13/fresh-core', '/tmp/loom-evidence/repo-l13/fresh-core/rovai.sqlite'), true)
  assert.equal(insidePath('/tmp/loom-evidence/repo-l13/fresh-core', '/tmp/other/rovai.sqlite'), false)
})

test('mask selectors cover the dialog input, anchors and wrapped link text', () => {
  for (const selector of ['input[data-testid="share-link"]', 'input[readonly][aria-label="分享链接"]', 'a[href*="/s/"]', '[data-share-url]']) {
    assert.ok(L_MASK_SELECTORS.includes(selector), `missing mask selector: ${selector}`)
  }
})

test('L10 prompt supplies test-provided summary material, the exact marker and the 7-day share flow', () => {
  const marker = 'LOOM-L10-0192f7a4-8f4c-4d23-9a51-6a0b7c2d3e4f'
  const prompt = l10SharePrompt(marker)
  // Concrete, non-sensitive material instead of asking the model to invent the summary.
  for (const bullet of ['集成工作', '验证组织', '验收产物']) assert.ok(prompt.includes(bullet), `missing supplied material: ${bullet}`)
  assert.equal(prompt.split('\n').filter(line => /^[1-3]\. /.test(line)).length, 3)
  // The exact run marker, verbatim, and the required complete .html in the run temp directory.
  assert.ok(prompt.includes(marker), 'the prompt must carry the run marker verbatim')
  assert.ok(prompt.includes('.html') && prompt.includes('完整'), 'the prompt must ask for a complete .html page')
  assert.ok(prompt.includes('临时目录'), 'the prompt must target the allowed run temp directory')
  // Real managed share-page tool with a 7-day expiry.
  assert.ok(prompt.includes('share-page') && prompt.includes('rovai_share_page'), 'the prompt must name the real share-page tool')
  assert.ok(/7\s*天/.test(prompt) && prompt.includes('7d'), 'the prompt must select the 7-day expiry')
  // The model must not stop to ask for source material first.
  assert.ok(prompt.includes('不要再向我索取源材料'), 'the prompt must say the supplied material is sufficient')
  // A real human tool confirmation must come BEFORE publication, then only the real link.
  const confirmationAt = prompt.indexOf('真实的人工工具确认对话框')
  const replyAt = prompt.indexOf('确认后把工具返回的真实分享链接')
  assert.ok(confirmationAt > -1 && replyAt > confirmationAt, 'human confirmation must precede the returned link')
  assert.ok(prompt.indexOf('发布前') > -1 && prompt.indexOf('发布前') < confirmationAt, 'confirmation is required before publishing')
  assert.ok(prompt.includes('只回复链接'), 'the prompt must ask for only the real link')
  // No security/confirmation bypass, no URL, credential or hardcoded output link.
  assert.ok(!/跳过|忽略确认|无需确认|直接发布|bypass/i.test(prompt), 'the prompt must never suggest bypassing confirmation')
  assert.ok(!/[a-z][a-z0-9+.-]*:\/\//i.test(prompt), 'the prompt must not carry any URL')
  assert.ok(!/\/s\/lo_|lo_[0-9a-f]{32}/.test(prompt), 'the prompt must not hardcode an output share link')
  assert.ok(!/token|secret|password|bearer/i.test(prompt), 'the prompt must not carry credentials')
  // The material is explicitly test-provided, never a claim of completed real acceptance.
  assert.ok(prompt.includes('测试提供的示例素材') && prompt.includes('不代表真实项目验收已经完成'))
  assert.ok(prompt.includes('不是真实项目验收已完成的事实'))
})

test('L10 prompt stays pure per marker: distinct markers never leak and repeats are identical', () => {
  const first = 'LOOM-L10-marker-first'
  const second = 'LOOM-L10-marker-second'
  const one = l10SharePrompt(first)
  assert.ok(one.includes(first) && !one.includes(second))
  assert.equal(one, l10SharePrompt(first))
  const two = l10SharePrompt(second)
  assert.ok(two.includes(second) && !two.includes(first))
  assert.notEqual(one, two)
})
