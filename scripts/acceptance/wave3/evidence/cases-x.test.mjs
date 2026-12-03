import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { casesX, X01, X02, X03, X04 } from './cases-x.mjs'
import { gzipSync } from 'node:zlib'
import { BUSINESS_TABLES } from './export-inspection.mjs'

const fakeBrowser = overrides => ({
  evaluate: async () => false, wait: async () => {}, click: async () => {}, navigate: async () => {}, on: () => () => {},
  send: async () => {}, setFiles: async () => {}, ...overrides
})

test('four canonical named X cases', () => {
  assert.deepEqual(Object.keys(casesX), ['X01', 'X02', 'X03', 'X04'])
  for (const [id, fn] of Object.entries(casesX)) assert.equal(fn.name, id)
})

test('missing fixture or prerequisites block without touching the browser', async () => {
  for (const fn of [X01, X02, X03, X04]) await assert.rejects(fn({ options: {} }), error => error.blocked === true)
})

test('X01 fails explicitly when the self-export control is absent', async () => {
  const shots = []
  await assert.rejects(
    X01({ options: {}, fixture: { origin: 'http://fixture.invalid', root: '.' }, aRegistered: true, aUserId: 'user-a-1', identity: null, secrets: [],
      browser: fakeBrowser(), receipt: async () => {}, terminalStatus: async () => {}, shots: async name => shots.push(name) }),
    error => !error.blocked && /self-export control/.test(error.message))
  assert.deepEqual(shots, ['self-export-missing'])
})

test('X01 requires the confirm dialog and picks only the A-targeted export-shaped request', async () => {
  const out = await mkdtemp(fileURLToPath(new URL('./.pure-test-', import.meta.url)))
  const savedFetch = globalThis.fetch
  const receipts = []
  globalThis.fetch = async () => ({ status: 200, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) })
  try {
    const root = join(out, 'fixture'); await mkdir(join(root, 'downloads'), { recursive: true })
    const zipBytes = Buffer.from([0x50, 0x4b, 3, 4, 1, 2, 3, 4])
    // 被动观测注入：无关请求、含 A id 的审计请求（非 export 形状）、A 的导出请求、B 的导出请求。
    const requests = [
      { method: 'GET', url: 'http://fixture.invalid/api/v1/capabilities', postData: null },
      { method: 'GET', url: 'http://fixture.invalid/api/v1/admin/users/user-a-1/audit-log', postData: null },
      { method: 'GET', url: 'http://fixture.invalid/api/v1/tenants/user-a-1/export', postData: null },
      { method: 'POST', url: 'http://fixture.invalid/api/v1/tenants/user-b-2/export', postData: JSON.stringify({ userId: 'user-b-2' }) }
    ]
    const clickWrite = async expression => { if (expression.includes('a[download]')) await writeFile(join(root, 'downloads', 'export.zip'), zipBytes) }
    const c = { options: {}, fixture: { origin: 'http://fixture.invalid', root, provider: { select() {} } }, aRegistered: true, aUserId: 'user-a-1', aAccount: 'acceptance-a', aPassword: 'pw', identity: null, secrets: [],
      receipt: async (name, data) => receipts.push({ name, data }), terminalStatus: async () => {}, shots: async () => {} }
    // 无确认提示必须 fail（确认是验收标准的一部分，不许吞）。
    c.browser = fakeBrowser({
      evaluate: async expression => {
        if (expression.includes('web-login')) return false
        if (expression.includes('导出')) return true
        if (expression.includes('innerText')) return true
        return false
      },
      wait: async expression => { if (expression.includes('alertdialog')) throw Error('no dialog in this fake') },
      on: () => () => {}, click: async () => {}
    })
    await assert.rejects(X01(c), /must appear and be confirmed/)
    // 确认后：真实 ZIP + 只认 A 本人的 export 端点。
    c.browser = fakeBrowser({
      evaluate: async expression => {
        if (expression.includes('web-login')) return false
        if (expression.includes('导出')) return true
        if (expression.includes('alertdialog')) return true
        if (expression.includes('innerText')) return true
        return false
      },
      click: clickWrite,
      on: (method, listener) => { requests.forEach(request => listener({ request })); return () => {} }
    })
    await X01(c)
    assert.equal(receipts.at(-1).data.exportRequest.path, '/api/v1/tenants/user-a-1/export', 'the audit request carrying the same id must not be picked')
    assert.equal(receipts.at(-1).data.exportRequest.userTargeted, true)
    assert.equal(c.selfExportPath, 'tenants/user-a-1/export')
    assert.equal(c.selfExportMethod, 'GET')
  } finally { globalThis.fetch = savedFetch; await rm(out, { recursive: true, force: true }) }
})

test('X02 enforces two roots, exact nine tables, own-data scope and credential-free entries', async t => {
  const out = await mkdtemp(fileURLToPath(new URL('./.pure-test-', import.meta.url)))
  t.after(() => rm(out, { recursive: true, force: true }))
  const path = join(out, 'x.zip'); await writeFile(path, Buffer.from([0x50, 0x4b, 3, 4]))
  const tables = ['camp', 'camp_member', 'conversation', 'camp_message', 'conversation_message', 'memory', 'memory_revision', 'task', 'message_attachment']
  const payload = (rowsByTable, tableList = tables) => JSON.stringify({ sqlite: { tables: tableList.map(table => ({ table, rows: rowsByTable[table] ?? [] })) } })
  const exec = exported => async (command, args, opts = {}) => {
    if (command === 'unzip' && args[0] === '-Z1') return { code: 0, stdout: 'camp-files/x.json\nattachments/y.json\n' }
    if (command === 'unzip' && args[0] === '-p' && args[2] === 'camp-files/x.json') return { code: 0, stdout: exported }
    if (command === 'jq') return { code: 0, stdout: '' }
    return { code: 0, stdout: '' }
  }
  const ownRows = { camp: [{ title: '验收房间 A' }], camp_member: [{ userId: 'user-a-1' }] }
  const base = { options: { zipInspection: { entry: 'camp-files/x.json', jqFilter: '.' } }, selfExportFile: path, roomCreated: true, aUserId: 'user-a-1', secrets: ['member-secret'], exec: exec(payload(ownRows)), receipt: async () => {}, terminalCommand: async () => ({ logPath: 'log' }), shots: async () => {} }
  await X02({ ...base })
  // 业务助手 member_id（assistant id）绝不能当作 cloudUserId 使用——不得因此误报。
  const withAssistant = payload({ ...ownRows, message_attachment: [{ member_id: 'assistant-9', attachmentId: 'a1' }] })
  await X02({ ...base, exec: exec(withAssistant) })
  const eightTables = Object.fromEntries(tables.filter(t => t !== 'memory').map(t => [t, t === 'camp' ? [{ title: '验收房间 A' }] : []]))
  await assert.rejects(X02({ ...base, exec: exec(payload(eightTables, tables.filter(t => t !== 'memory'))) }), /nine-table/)
  const leaking = JSON.stringify({ sqlite: { tables: tables.map(table => ({ table, rows: table === 'camp' ? [{ title: '验收房间 A', note: 'member-secret' }] : table === 'camp_member' ? [{ userId: 'user-a-1' }] : [] })) } })
  await assert.rejects(X02({ ...base, exec: exec(leaking) }), /Credential-free/)
  // 他人数据必须在范围检查中被拒。
  const withB = payload({ camp: [{ title: '验收房间 A' }], camp_member: [{ userId: 'user-a-1' }, { userId: 'user-b-2' }] })
  await assert.rejects(X02({ ...base, exec: exec(withB) }), /only member A own data/)
  // 空引用集合不能证明范围。
  const noRefs = payload({ camp: [{ title: '验收房间 A' }] })
  await assert.rejects(X02({ ...base, exec: exec(noRefs) }), /scope cannot be proven/)
  await assert.rejects(X02({ ...base, options: {} }), error => error.blocked === true)
})

test('X02 accepts production gzip envelope ownership with no cloud ids in business rows', async t => {
  const out = await mkdtemp(fileURLToPath(new URL('./.pure-test-', import.meta.url)))
  t.after(() => rm(out, { recursive: true, force: true }))
  const file = join(out, 'a.export.json.gz')
  const data = { userId: 'user-a-1', files: [{path:'camp-files/a'}, {path:'attachments/1/a'}], sqlite: { tables: BUSINESS_TABLES.map(table => ({table, rows: table === 'camp' ? [{title:'验收房间 A'}] : []})) } }
  const run = async userId => {
    const raw = JSON.stringify({...data,userId}); await writeFile(file, gzipSync(raw))
    await X02({ options:{}, selfExportFile:file, roomCreated:true, aUserId:'user-a-1', secrets:[],
      exec:async command=>({code:0,stdout:command==='gunzip'?raw:'true'}), terminalCommand:async()=>{}, receipt:async()=>{}, shots:async()=>{} })
  }
  await run('user-a-1')
  await assert.rejects(run('user-b-2'), /member A own data/)
})

test('X03 requires a real 403 on the concrete A-targeted resource; other statuses fail', async () => {
  const run = async status => {
    const saved = globalThis.fetch, terminal = [], receipts = []
    globalThis.fetch = async () => ({ status, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(JSON.stringify({})) })
    try {
      await X03({ options: {}, fixture: { origin: 'http://fixture.invalid', provider: { select() {} } }, selfExportPath: 'tenants/user-a-1/export', selfExportMethod: 'POST', selfExportBody: { userId: 'user-a-1' }, inviteB: 'i', bPassword: 'pw', identity: null, secrets: [], aUserId: 'user-a-1',
        browser: fakeBrowser({ evaluate: async expression => expression.includes('session') ? 'b-session' : false }),
        receipt: async (name, data) => receipts.push({ name, data }),
        terminalStatus: async (name, status, wanted) => terminal.push({ name: name.toUpperCase(), status, wanted }), shots: async () => {} })
      return { terminal, receipts }
    } finally { globalThis.fetch = saved }
  }
  const ok = await run(403)
  assert.deepEqual(ok.terminal[0], { name: 'B-SELF-EXPORT-FORBIDDEN', status: 403, wanted: 403 })
  await assert.rejects(run(200), /Unexpected HTTP status/)
  // 非指向 A 的资源（如任意端点）必须在复放前被拒。
  await assert.rejects(X03({ options: {}, fixture: { origin: 'http://fixture.invalid', provider: { select() {} } }, selfExportPath: 'exports/latest', inviteB: 'i', bPassword: 'pw', identity: null, secrets: [], aUserId: 'user-a-1',
    browser: fakeBrowser(), receipt: async () => {}, terminalStatus: async () => {}, shots: async () => {} }),
    error => !error.blocked && /concrete A-targeted/.test(error.message))
})

test('X04 fails on missing audit UI, empty audit and missing category', async () => {
  // 已 claim 的登录页：GitHub 登录按钮探测必须为 true，否则会误入 claim 分支。
  const browserFor = (auditText, rows) => fakeBrowser({
    evaluate: async expression => {
      if (expression.includes('使用 GitHub 登录')) return true
      if (expression.includes('ln-settings-row-description')) return rows
      if (expression.includes('settings-admin-audit')) return auditText
      return false
    }
  })
  const base = { options: {}, fixture: { origin: 'http://fixture.invalid', provider: { select() {} }, claimCode: 'claim' }, aRegistered: true, aAccount: 'acceptance-a', identity: null, secrets: [],
    receipt: async () => {}, terminalStatus: async () => {}, shots: async () => {} }
  await assert.rejects(X04({ ...base, browser: browserFor(null, []) }), error => !error.blocked && /Audit UI missing/.test(error.message))
  await assert.rejects(X04({ ...base, browser: browserFor('管理员\n', []) }), error => !error.blocked && /must not be empty/.test(error.message))
  await assert.rejects(X04({ ...base, browser: browserFor('管理员\n审计', ['r1']) }), error => !error.blocked && /must contain the member self-export entry/.test(error.message))
  await X04({ ...base, browser: browserFor('管理员\n审计\nmember.export', ['r1', 'r2']) })
})
