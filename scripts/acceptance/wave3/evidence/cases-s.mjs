import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'

const blocked = message => { throw Object.assign(Error(message), { blocked: true }) }
export const requiredSuites = ['cospan', 'detached', 'loom-web', 'r-new', 'cospan-node-1', 'cospan-node-2', 'cloud-member-lifecycle']
export async function S01(c) {
  const head = await c.terminalCommand('git', ['-C', c.cwd, 'rev-parse', 'HEAD'], 'HEAD')
  const status = await c.terminalCommand('git', ['-C', c.cwd, 'status', '--short'], 'STATUS')
  c.commit = (await readFile(head.logPath, 'utf8')).trim()
  await c.terminalScreenshot([head.logPath, status.logPath], 'checkout')
  if (!c.options.expectedCommit) blocked('Supply --expected-commit for final commit comparison')
  assert.equal(c.commit, c.options.expectedCommit)
  assert.equal((await readFile(status.logPath, 'utf8')).trim(), '', 'Final checkout must be clean')
  const timestamp = await c.exec('git', ['-C', c.cwd, 'show', '-s', '--format=%ct', 'HEAD'])
  assert.equal(timestamp.code, 0)
  assert.ok(Date.now() > Number(timestamp.stdout.trim()) * 1000, 'Evidence must be newer than commit')
}
export async function S02(c) {
  if (process.platform !== 'linux') blocked('S02 requires Linux runner')
  for (const [command, args] of [['lscpu', []], ['free', ['-h']], ['df', ['-h']], ['ldd', ['--version']], ['node', ['-v']], ['rustc', ['-V']]]) await c.terminalCommand(command, args, command.toUpperCase())
  if (!c.options.colabId || c.options.colabId.length <= 8) blocked('Supply full --colab-id longer than eight characters; only suffix recorded')
  await c.receipt('machine', { colabIdSuffix: c.options.colabId.slice(-8) })
  await c.terminalScreenshot(c.currentTerminalLogs(), 'machine')
}
export async function S03(c) {
  const assets = c.options.assets
  if (!Array.isArray(assets) || assets.length !== 5 || assets.filter(a => a.kind === 'binary').length !== 4 || assets.filter(a=>a.kind === 'linux-package').length !== 1) blocked('Supply four binary assets and one Linux package with expected sha256')
  for (const asset of assets) {
    if (typeof asset.path !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256 ?? '')) blocked('Invalid asset path/hash')
    const info=await stat(asset.path).catch(()=>null)
    if(!info?.isFile())blocked('Supplied asset file unavailable')
    const command = await c.terminalCommand('sha256sum', [asset.path], `ASSET-${assets.indexOf(asset) + 1}`)
    const actual = (await readFile(command.logPath, 'utf8')).trim().split(/\s/)[0]
    assert.equal(actual, asset.sha256, 'Asset digest differs from supplied manifest')
    // Independently compare the bytes used by the harness as well.
    assert.equal(createHash('sha256').update(await readFile(asset.path)).digest('hex'), asset.sha256)
  }
  await c.receipt('assets', assets.map(({ kind, sha256 }) => ({ kind, sha256 })))
  await c.terminalScreenshot(c.currentTerminalLogs(), 'asset-hashes')
}
export async function S04(c) {
  if (process.platform !== 'linux') blocked('S04 requires provisioned Linux users and directories')
  if (!c.options.isolation) blocked('Supply isolation users and directory paths; runner never provisions or chmods system users')
  const { a = 'loom-a', b1 = 'loom-b1', b2 = 'loom-b2', aData = '/home/loom-a/data', bWork = '/home/loom-b1/work' } = c.options.isolation
  for (const user of [a, b1, b2]) await c.terminalCommand('id', [user], `ID-${user.toUpperCase()}`)
  await c.terminalCommand('ls', ['-ld', `/home/${a}`, `/home/${b1}`, `/home/${b2}`], 'HOMES')
  for (const [user, directory, suffix] of [[b1, aData, 'B-READ-A'], [a, bWork, 'A-READ-B']]) {
    const result = await c.terminalCommand('runuser', ['-u', user, '--', 'ls', directory], suffix, { allowNonzero: true })
    assert.notEqual(result.exitCode, 0, 'Cross-user read unexpectedly succeeded')
    assert.match(await readFile(result.logPath, 'utf8'), /Permission denied/, 'Nonzero alone is not isolation proof')
  }
  await c.terminalScreenshot(c.currentTerminalLogs(), 'isolation')
}
export async function S05(c) {
  const suites = c.options.suites
  if (!Array.isArray(suites) || requiredSuites.some(name => !suites.some(s=>s.name === name))) blocked('Supply every required S05 suite command explicitly')
  const results = []
  for (const suite of suites) {
    if (!requiredSuites.includes(suite.name) || typeof suite.command !== 'string' || !Array.isArray(suite.args) || !suite.passCountPattern || (suite.command === 'git' && suite.args[0] !== '-C')) blocked('Each named suite needs command, args, cwd and passCountPattern')
    const reply = await c.terminalCommand(suite.command, suite.args, suite.name.toUpperCase(), { cwd: suite.cwd ?? c.cwd, allowNonzero: true })
    const log = await readFile(reply.logPath, 'utf8'), match = new RegExp(suite.passCountPattern, 'm').exec(log)
    const passedCount = match ? Number(match[1]) : null
    results.push({ name: suite.name, exitCode: reply.exitCode, passedCount })
  }
  await c.receipt('test-exit-codes', results)
  await c.terminalScreenshot(c.currentTerminalLogs(), 'test-summary')
  assert.ok(results.every(r=>r.exitCode === 0 && Number.isSafeInteger(r.passedCount) && r.passedCount > 0), 'All suites require actual zero exits and positive pass counts')
}
export const casesS = { S01, S02, S03, S04, S05 }
