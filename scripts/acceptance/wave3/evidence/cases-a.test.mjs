import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { casesA, A01, A02, A03, A04, A04b, A04c, A07, A09, A11, A13, A14, A15, buildMailEnv, startAFixture } from './cases-a.mjs'

const NOTICE = '如果这个邮箱注册过，我们已发送邮件'
const SINK = { origin: 'http://127.0.0.1:8025', sslCertFile: '/tmp/ca.pem' }
const ORIGIN = 'http://127.0.0.1:9'
const A_EMAIL = 'acceptance-a@fixture.test'
const fakeBrowser = overrides => ({
  evaluate: async () => false, wait: async () => {}, click: async () => {}, navigate: async () => {}, on: () => () => {},
  send: async () => {}, setFiles: async () => {}, ...overrides
})
// 自管可重启夹具 mock：必须带 restart；重启计数供 A04c 之类按轮次决定投递行为。
const managedFixture = overrides => {
  const fixture = { origin: ORIGIN, aManaged: true, provider: { select() {} }, claimCode: 'claim-code', legacyToken: 'legacy', restartCount: 0,
    restart: async next => { fixture.restartCount++; return { origin: `${ORIGIN.replace(':9', ':' + (10 + fixture.restartCount))}`, administratorToken: `legacy-next-${fixture.restartCount}`, ...(next ? {} : {}) } }, ...overrides }
  return fixture
}
// 与 run-all 一致的独占回执：同 case 同名第二次写入必须抛 EEXIST（这正是第 1 项 bug 的回归）。
const strictReceipt = caseId => {
  const seen = new Set(), receipts = []
  const receipt = async (name, data) => {
    const key = `${caseId}_${name}`
    if (seen.has(key)) throw Object.assign(Error(`EEXIST: receipt ${key} already written (run-all exclusive write)`), { code: 'EEXIST' })
    seen.add(key); receipts.push({ name, data })
  }
  return { receipt, receipts, seen }
}

test('all seventeen A cases keep canonical names including A04b/A04c', () => {
  assert.deepEqual(Object.keys(casesA), ['A01', 'A02', 'A03', 'A04', 'A04b', 'A04c', 'A05', 'A06', 'A07', 'A08', 'A09', 'A10', 'A11', 'A12', 'A13', 'A14', 'A15'])
  for (const [id, fn] of Object.entries(casesA)) assert.equal(fn.name, id)
})

test('every A case blocks without the mail-sink fixture and never starts a Host', async () => {
  for (const fn of Object.values(casesA)) await assert.rejects(fn({ options: {}, secrets: [], aTokens: [] }), error => error.blocked === true)
})

test('a missing context is blocked, never a bare TypeError', async () => {
  for (const fn of Object.values(casesA)) await assert.rejects(fn(), error => error.blocked === true)
})

test('mail env builders match the documented contract; SMTP demands the CA; none emits nothing', () => {
  assert.deepEqual(buildMailEnv(SINK, 'http'), { LOOM_MAIL_FROM: 'loom-acceptance@fixture.test', LOOM_MAIL_TRANSPORT: 'http', LOOM_MAIL_API_URL: 'http://127.0.0.1:8025/emails', LOOM_MAIL_API_KEY: 'disposable-test-key' })
  const smtp = buildMailEnv(SINK, 'smtp')
  assert.equal(smtp.LOOM_MAIL_TRANSPORT, 'smtp')
  assert.equal(smtp.LOOM_SMTP_PORT, '1587')
  assert.equal(smtp.SSL_CERT_FILE, '/tmp/ca.pem')
  assert.deepEqual(buildMailEnv(SINK, 'none'), {})
  const broken = buildMailEnv(SINK, 'auto-broken')
  assert.equal(broken.LOOM_MAIL_TRANSPORT, 'auto')
  assert.equal(broken.LOOM_SMTP_PORT, '1')
  const smtpBroken = buildMailEnv(SINK, 'smtp-broken')
  assert.equal(smtpBroken.LOOM_SMTP_PORT, '1')
  assert.equal(smtpBroken.LOOM_MAIL_API_URL, undefined, 'smtp-broken must not configure any HTTP fallback')
  assert.throws(() => buildMailEnv(undefined, 'http'), error => error.blocked === true)
  assert.throws(() => buildMailEnv({ origin: 'x' }, 'smtp'), error => error.blocked === true)
  assert.throws(() => buildMailEnv(SINK, 'other'), error => error.blocked === true)
})

test('restart fixture contract: non-Linux or missing binary/ui blocks; no Host is launched', async () => {
  await assert.rejects(startAFixture({ out: 'whatever', binary: '', uiDirectory: '' }), error => error.blocked === true)
  await assert.rejects(startAFixture({}), error => error.blocked === true)
})

test('A13 blocks when the fixture lacks the self-managed restart capability', async () => {
  await assert.rejects(A13({ options: { auth: { mailSink: SINK } }, fixture: { origin: ORIGIN, aManaged: true }, newBrowser: async () => fakeBrowser(), secrets: [], aTokens: [] }), error => error.blocked === true)
})

// 收信箱 URL 遮罩回归：遮罩脚本必须等 root 再 wrap、监听 document（document_start 时 root 可能为 null），
// 且脚本写入的 span 属性必须与 newBrowser 注册的 maskSelectors 一致（视觉遮罩复用既有机制，新页面立即生效）。
test('sink URL mask script waits for the root and its attribute matches the registered mask selector', async () => {
  const { SINK_URL_MASK_SCRIPT, SINK_URL_MASK_SELECTOR } = await import('./cases-a.mjs')
  assert.ok(SINK_URL_MASK_SCRIPT.includes("setAttribute('data-wave3-masked-url', '')"), 'the wrapper must mark the URL span')
  assert.ok(SINK_URL_MASK_SELECTOR.includes('[data-wave3-masked-url]'), 'the registered selector must target that attribute')
  assert.equal(SINK_URL_MASK_SELECTOR.includes('article pre'), true, 'only sink mail bodies are element-masked')
  assert.ok(SINK_URL_MASK_SCRIPT.includes('observe(document,'), 'observe document, not a possibly-null documentElement')
  assert.ok(SINK_URL_MASK_SCRIPT.includes('if (document.documentElement) wrap(document)'), 'wrap must wait for the root')
  assert.equal(SINK_URL_MASK_SCRIPT.includes('observe(document.documentElement'), false, 'never observe a possibly-null root')
})

// A01：OAuth provider 集合必须严格等于 {github, google}——LinuxDO/微信等任何第三方都会失败。
test('A01 captures the real OAuth provider set and rejects any third-party provider', async () => {
  const run = async providerTexts => {
    const { receipt, receipts } = strictReceipt('A01')
    const browser = fakeBrowser({
      evaluate: async expression => {
        if (expression.includes('认领并绑定管理员')) return false
        if (expression.includes("querySelectorAll('.web-login button")) return providerTexts.map(text => { const m = /使用\s*([^\s（(]+)/.exec(text); return m ? m[1].toLowerCase() : '' })
        if (expression.includes('innerText')) return 'GitHub\nGoogle\n邮箱密码\n忘记密码'
        if (expression.includes('#web-login-password')) return true
        return false
      }
    })
    const c = { options: { auth: { mailSink: SINK } }, fixture: managedFixture(), aGateOpen: true, aBrowser: browser, browser, identity: null, secrets: [], receipt, terminalStatus: async () => {}, shots: async () => {} }
    await A01(c)
    return receipts
  }
  const ok = await run(['使用 GitHub 登录', '使用 Google 登录'])
  assert.deepEqual(ok.find(r => r.name === 'login-methods').data.oauthProviders, ['github', 'google'])
  await assert.rejects(run(['使用 GitHub 登录', '使用 Google 登录', '使用 LinuxDO 登录']), /exactly GitHub and Google/)
  await assert.rejects(run(['使用 GitHub 登录', '使用 Google 登录', '使用 微信 扫码登录']), /exactly GitHub and Google/)
})

// A02：中性防枚举句 + 邮件真实到达 + 全程回执名唯一（strictReceipt 拒绝重复）。
test('A02 requires the neutral notice, a real arriving mail and unique receipt names', async () => {
  const run = async noticeText => {
    const messages = []
    const { receipt, receipts } = strictReceipt('A02')
    const browser = fakeBrowser({
      evaluate: async expression => {
        if (expression.includes('使用 GitHub 登录')) return true
        if (expression.includes('忘记密码')) return true
        if (expression.includes('ln-review-card')) return 'invite-token-1'
        if (expression.includes('重新发送')) return true
        if (expression.includes('input[type=email]') && expression.includes('querySelector')) return true
        if (expression.includes('[role=alert]') || expression.includes('role=status')) return noticeText
        return false
      },
      click: async expression => {
        if (expression.includes('重新发送') || expression.includes('submit')) {
          messages.push({ transport: 'HTTP', to: [A_EMAIL], subject: '验证邮箱', text: `请访问 ${ORIGIN}/email-verify?token=ver${messages.length + 1} 完成验证` })
          if (expression.includes('submit')) messages.push({ transport: 'HTTP', to: [A_EMAIL], subject: '重置密码', text: `请访问 ${ORIGIN}/password-reset?token=tok${messages.length}；链接有效期30分钟` })
        }
      }
    })
    const fetches = []
    const saved = globalThis.fetch
    globalThis.fetch = async url => {
      fetches.push(String(url))
      if (String(url).includes('/messages')) return { status: 200, json: async () => messages }
      return { status: 200, headers: { get: () => null }, arrayBuffer: async () => Buffer.from('{}') }
    }
    try {
      const c = { options: { auth: { mailSink: SINK } }, fixture: managedFixture(), aGateOpen: true, aBrowser: browser, browser, identity: null, aAccount: 'acceptance-a', aPassword: 'pw-1', aEmail: A_EMAIL, secrets: [], receipt, terminalStatus: async () => {}, shots: async () => {}, out: '.' }
      await A02(c)
      return { receipts, fetches }
    } finally { globalThis.fetch = saved }
  }
  const ok = await run(NOTICE)
  const names = ok.receipts.map(r => r.name)
  assert.deepEqual(names, ['labeled-setup-member-registered', 'labeled-setup-email-verified', 'registered-email-notice'])
  assert.equal(ok.receipts.at(-1).data.mailArrived, true)
  assert.ok(ok.fetches.every(url => url.startsWith('http://127.0.0.1:8025/')), 'only the configured sink origin is queried')
  await assert.rejects(run('请稍后再试'), /neutral anti-enumeration notice/)
  await assert.rejects(run('已经发送邮件给可能注册的用户'), /neutral anti-enumeration notice/)
})

// A03：同一句提示 + 有界稳定窗口内零邮件；窗口内到达即失败。
test('A03 demands the same notice and a bounded stable no-mail window', async () => {
  const run = async ({ noticeText = NOTICE, mailAfterFirstSample }) => {
    const messages = []
    let samples = 0
    const { receipt, receipts } = strictReceipt('A03')
    const browser = fakeBrowser({
      evaluate: async expression => {
        if (expression.includes('忘记密码')) return true
        if (expression.includes('input[type=email]') && expression.includes('querySelector')) return true
        if (expression.includes('[role=alert]') || expression.includes('role=status')) return noticeText
        return false
      },
      click: async () => { if (mailAfterFirstSample) messages.push({ transport: 'HTTP', to: ['nobody@fixture.test'], subject: 'reset', text: 'late arrival' }) }
    })
    const saved = globalThis.fetch
    globalThis.fetch = async () => ({ status: 200, json: async () => (mailAfterFirstSample && ++samples > 1 ? messages : messages) })
    try {
      const c = { options: { auth: { mailSink: SINK } }, fixture: managedFixture(), aBrowser: browser, browser, identity: null, aResetNotice: NOTICE, secrets: [], receipt, terminalStatus: async () => {}, shots: async () => {} }
      await A03(c)
      return receipts
    } finally { globalThis.fetch = saved }
  }
  const ok = await run({ noticeText: NOTICE, mailAfterFirstSample: false })
  assert.equal(ok.find(r => r.name === 'unregistered-email').data.stableWindowMs, 3000)
  await assert.rejects(run({ mailAfterFirstSample: true }), /No mail may arrive/)
  await assert.rejects(run({ mailAfterFirstSample: false, noticeText: '不同的提示' }), /exactly the same notice/)
})

// A04：两轮 transport、收信箱网页截图、回执名逐步后缀（strictReceipt 拒绝重复即回归第 1 项）。
test('A04 runs both transport rounds with unique labeled-setup receipts and real mails', async () => {
  const messages = []
  let forgotClicks = 0
  const { receipt, receipts } = strictReceipt('A04')
  const navigations = []
  const browser = fakeBrowser({
    evaluate: async expression => {
      if (expression.includes('忘记密码')) return true
      if (expression.includes('input[type=email]') && expression.includes('querySelector')) return true
      if (expression.includes('[role=alert]') || expression.includes('role=status')) return NOTICE
      return false
    },
    click: async expression => {
      if (expression.includes('submit')) {
        forgotClicks++
        messages.push({ transport: forgotClicks === 1 ? 'SMTP' : 'HTTP', to: [A_EMAIL], subject: `重置密码 ${forgotClicks}`, text: `请访问 ${ORIGIN}/password-reset?token=tok${forgotClicks} 完成；链接有效期30分钟` })
      }
    },
    navigate: async url => navigations.push(String(url))
  })
  const saved = globalThis.fetch
  globalThis.fetch = async url => String(url).includes('/messages') ? { status: 200, json: async () => messages } : { status: 200, headers: { get: () => null }, arrayBuffer: async () => Buffer.from('{}') }
  try {
    const c = { options: { auth: { mailSink: SINK } }, fixture: managedFixture(), aGateOpen: true, aBrowser: browser, browser, identity: null, aEmail: A_EMAIL, secrets: [], aTokens: [], receipt, terminalStatus: async () => {}, shots: async () => {}, out: '.' }
    await A04(c)
    const names = receipts.map(r => r.name)
    assert.ok(names.includes('labeled-setup-transport-smtp') && names.includes('labeled-setup-transport-http'), 'each restart step gets its own receipt name')
    assert.equal(names.filter(n => n.startsWith('labeled-setup')).length, 2)
    assert.equal(receipts.find(r => r.name === 'mail-transports').data.smtp, true)
    assert.ok(navigations.length >= 2, 'restart must really navigate to the new origin')
    assert.ok(c.aTokens.length >= 2, 'reset tokens collected for A14')
  } finally { globalThis.fetch = saved }
})

// A04b：成功提示必须在产品侧截图，且收信箱真实收到；失败语义一律拒。
test('A04b requires a success presentation in the product and the real sink mail', async () => {
  const run = async ({ noticeText, deliver }) => {
    const messages = []
    const shots = []
    const { receipt, receipts } = strictReceipt('A04b')
    const browser = fakeBrowser({
      evaluate: async expression => {
        if (expression.includes('使用 GitHub 登录')) return true
        if (expression.includes('测试邮件')) return true
        if (expression.includes('[role=alert]') || expression.includes('role=status') || expression.includes('alertdialog')) return noticeText
        return false
      },
      click: async expression => { if (expression.includes('测试邮件') && deliver) messages.push({ transport: 'HTTP', to: ['admin@fixture.test'], subject: '测试邮件', text: 'ok' }) }
    })
    const saved = globalThis.fetch
    globalThis.fetch = async () => ({ status: 200, json: async () => messages })
    try {
      const c = { options: { auth: { mailSink: SINK } }, fixture: managedFixture(), aGateOpen: true, aBrowser: browser, browser, identity: null, secrets: [], receipt, terminalStatus: async () => {}, shots: async name => shots.push(name), out: '.' }
      await A04b(c)
      return { shots, receipts }
    } finally { globalThis.fetch = saved }
  }
  const ok = await run({ noticeText: '测试邮件已发送成功', deliver: true })
  assert.deepEqual(ok.shots, ['admin-test-mail-success', 'admin-test-mail-sink-simulated'], 'product success shot must come before the sink shot')
  await assert.rejects(run({ noticeText: '发送失败：SMTP 无法连接', deliver: false }), /success/)
  await assert.rejects(run({ noticeText: '已发送成功', deliver: false }), /No test mail arrived/)
})

// A04c：两轮——smtp-only 死端点必须呈现失败且窗口内零投递；auto 轮降级 HTTP 收到；回执名唯一。
test('A04c proves smtp-only failure with zero delivery, then the auto HTTP fallback', async () => {
  const messages = []
  const shots = []
  const { receipt, receipts } = strictReceipt('A04c')
  const browser = fakeBrowser({
    evaluate: async expression => {
      if (expression.includes('使用 GitHub 登录')) return true
      if (expression.includes('测试邮件')) return true
      if (expression.includes('[role=alert]') || expression.includes('role=status') || expression.includes('alertdialog')) return '测试邮件发送失败：SMTP 服务器无法连接，请检查发信配置或联系管理员'
      return false
    },
    click: async () => {}
  })
  // click 需要感知轮次：改用可变 harness 状态。
  let round = 0
  const fixture = managedFixture()
  const originClick = browser.click
  browser.click = async expression => {
    if (expression.includes('测试邮件') && fixture.restartCount >= 2) messages.push({ transport: 'HTTP', to: ['admin@fixture.test'], subject: '测试邮件', text: 'ok' })
    return originClick(expression)
  }
  const saved = globalThis.fetch
  globalThis.fetch = async () => ({ status: 200, json: async () => messages })
  try {
    const c = { options: { auth: { mailSink: SINK } }, fixture, aGateOpen: true, aBrowser: browser, browser, identity: null, secrets: [], receipt, terminalStatus: async () => {}, shots: async name => shots.push(name), out: '.' }
    await A04c(c)
    const names = receipts.map(r => r.name)
    assert.ok(names.includes('labeled-setup-smtp-broken') && names.includes('labeled-setup-auto-broken'))
    assert.equal(names.filter(n => n.startsWith('labeled-setup')).length, 2)
    assert.deepEqual(shots, ['smtp-failure-presented', 'smtp-failure-http-fallback'])
    assert.equal(receipts.find(r => r.name === 'auto-fallback').data.smtpRoundDelivered, 0)
    assert.equal(receipts.find(r => r.name === 'auto-fallback').data.httpDelivered, true)
  } finally { globalThis.fetch = saved }
})

test('A09 asserts requests 1-3 are not limited, 4-5 are, and demands real 429 evidence', async () => {
  const run = async status => {
    const saved = globalThis.fetch, terminal = [], messages = []
    let calls = 0
    globalThis.fetch = async url => {
      if (String(url).includes('/messages')) return { status: 200, json: async () => messages }
      return { status, headers: { get: () => null }, arrayBuffer: async () => Buffer.from('{}') }
    }
    try {
      const browser = fakeBrowser({
        evaluate: async expression => {
          if (expression.includes('忘记密码')) return true
          if (expression.includes('input[type=email]') && expression.includes('querySelector')) return true
          if (expression.includes('[role=alert]') || expression.includes('role=status')) {
            calls++
            if (calls <= 3) { messages.push({ to: [A_EMAIL], transport: 'HTTP' }); return NOTICE }
            return '请稍后再试'
          }
          return false
        }
      })
      const { receipt, receipts } = strictReceipt('A09')
      const c = { options: { auth: { mailSink: SINK } }, fixture: managedFixture(), aBrowser: browser, browser, identity: null, secrets: [], aEmail: A_EMAIL, forgotPath: 'auth/password/request', forgotBody: { email: A_EMAIL }, aPassword: 'pw', aAccount: 'acceptance-a',
        receipt, terminalStatus: async (name, value, wanted) => terminal.push({ name: name.toUpperCase(), value, wanted }), shots: async () => {} }
      await A09(c)
      return { receipts, terminal }
    } finally { globalThis.fetch = saved }
  }
  const ok = await run(429)
  assert.deepEqual(ok.terminal[0], { name: 'RATE-LIMIT', value: 429, wanted: 429 })
  assert.deepEqual(ok.receipts.find(r => r.name === 'rate-limit-summary').data, { requests: 5, mailsSent: 3 })
  await assert.rejects(run(200), /Unexpected HTTP status/)
})

test('A11 screenshots the simulated sink page before consuming the verification link', async () => {
  const messages = []
  const shots = []
  const { receipt, receipts } = strictReceipt('A11')
  const browser = fakeBrowser({
    evaluate: async expression => {
      if (expression.includes('使用 GitHub 登录')) return true
      if (expression.includes('重新发送')) return true
      if (expression.includes('input[type=email]') && expression.includes('querySelector')) return true
      return false
    },
    click: async expression => { if (expression.includes('重新发送')) messages.push({ transport: 'HTTP', to: ['acceptance-c@fixture.test'], subject: '验证邮箱', text: `请访问 ${ORIGIN}/email-verify?token=ver9 完成验证` }) }
  })
  const saved = globalThis.fetch
  globalThis.fetch = async () => ({ status: 200, json: async () => messages })
  try {
    const c = { options: { auth: { mailSink: SINK } }, fixture: managedFixture(), aGateOpen: true, aBrowser: browser, browser, identity: null, secrets: [], aTokens: [],
      memberC: { account: 'acceptance-c', password: 'cpw', email: 'acceptance-c@fixture.test', verified: false }, aAccount: 'acceptance-a', aPassword: 'pw',
      receipt, terminalStatus: async () => {}, shots: async name => shots.push(name), out: '.' }
    await A11(c)
    assert.ok(shots.includes('verification-mail-sink-simulated'), 'the simulated sink page must be captured')
    assert.equal(c.memberC.verified, true)
    assert.equal(receipts.find(r => r.name === 'email-verified').data.account, 'acceptance-c')
  } finally { globalThis.fetch = saved }
})

test('A14 scans via stdin, never argv, unruns on unobservable digests and fails on plaintext', async () => {
  const out = await mkdtemp(fileURLToPath(new URL('./.pure-test-', import.meta.url)))
  const logPath = join(out, 'storage.log')
  const receipts = []
  const report = { tokensChecked: 2, filesScanned: 7, plaintextHits: 0, digestHits: 1, hashFormats: { bcrypt: 4 } }
  try {
    let stdin = null, argv = null
    const mk = reportVariant => {
      const { receipt, receipts: caseReceipts } = strictReceipt('A14')
      const c = { options: {}, fixture: managedFixture({ data: '/data' }), secrets: [], aTokens: ['tok-a', 'tok-b'],
        receipt, terminalScreenshot: async () => {},
        terminalCommand: async () => { await writeFile(logPath, JSON.stringify(reportVariant, null, 2) + '\n'); return { exitCode: 0, logPath } },
        exec: async (command, args, opts = {}) => { stdin = opts?.input ?? null; argv = args; return { code: 0, stdout: JSON.stringify(reportVariant, null, 2) + '\n' } } }
      return { c, caseReceipts }
    }
    const first = mk(report)
    await A14(first.c)
    assert.equal(stdin, 'tok-a\ntok-b', 'tokens must reach the scanner via stdin')
    assert.equal(JSON.stringify(argv).includes('tok-a'), false, 'tokens must never appear in argv')
    assert.equal(argv[1].includes('process.argv[process.argv.length - 1]'), true, 'the scanner must derive the dir from the last argv (regression: [2] was undefined)')
    assert.equal(argv[1].includes('process.argv[2]'), false)
    assert.equal(first.caseReceipts.at(-1).name, 'token-storage')
    assert.equal(first.caseReceipts.at(-1).data.digestHits, 1)
    assert.equal(first.caseReceipts.at(-1).data.plaintextHits, 0)
    // 仅零明文（digestHits=0，存储不可观测）→ unrun，不是 pass 也不是实现完成的 fail。
    await assert.rejects(A14(mk({ ...report, digestHits: 0 }).c), error => error.blocked === true && /not observable on disk/.test(error.message))
    // 明文命中必须失败。
    await assert.rejects(A14(mk({ ...report, plaintextHits: 2 }).c), /never appear in plaintext/)
    // 扫描脚本自身失败必须失败。
    const { receipt: receipt2 } = strictReceipt('A14b')
    await assert.rejects(A14({ options: {}, fixture: managedFixture({ data: '/data' }), secrets: [], aTokens: ['tok-a'], receipt: receipt2, terminalScreenshot: async () => {}, terminalCommand: async () => ({ exitCode: 0, logPath }), exec: async () => ({ code: 1, stdout: '' }) }), /must succeed/)
  } finally { await rm(out, { recursive: true, force: true }) }
})

test('A15 fails on empty audit or missing categories; passes only with all three', async () => {
  const auditText = '管理员\npassword.request\npassword.reset\nemail.verify'
  const browserFor = audit => fakeBrowser({
    evaluate: async expression => {
      if (expression.includes('使用 GitHub 登录')) return true
      if (expression.includes('ln-settings-row-description')) return audit ? ['r1', 'r2'] : []
      if (expression.includes('settings-admin-audit')) return audit
      return false
    }
  })
  const base = { options: {}, fixture: managedFixture(), identity: null, aRegisteredA: true, aAccount: 'acceptance-a', aPassword: 'pw', secrets: [], receipt: async () => {}, terminalStatus: async () => {}, shots: async () => {} }
  await assert.rejects(A15({ ...base, browser: browserFor(null), aBrowser: browserFor(null) }), error => !error.blocked && /Audit UI missing/.test(error.message))
  await assert.rejects(A15({ ...base, browser: browserFor('管理员\n'), aBrowser: browserFor('管理员\n') }), /must not be empty|categories absent/)
  await assert.rejects(A15({ ...base, browser: browserFor('管理员\npassword.request\npassword.reset\n'), aBrowser: browserFor('管理员\npassword.request\npassword.reset\n') }), /emailVerify/)
  await A15({ ...base, browser: browserFor(auditText), aBrowser: browserFor(auditText) })
})

test('A07 blocks without the TTL override config and rejects out-of-range values', async () => {
  await assert.rejects(A07({ options: {}, secrets: [], aTokens: [] }), error => error.blocked === true)
  await assert.rejects(A07({ options: { auth: { resetTtl: { env: 'X', value: '10' } } }, secrets: [], aTokens: [] }), error => error.blocked === true)
})
