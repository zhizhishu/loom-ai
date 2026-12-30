import test from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { rememberGalleryEditor, rememberGalleryArtifactCard, expectGalleryArtifactFocus } from './workbench-gallery.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const read = name => readFile(resolve(here, name), 'utf8')

test('gallery browser entry names the .tsx fixture, not the Node driver', async () => {
  const renderer = await read('renderer.tsx')
  const browserSpecifiers = [...renderer.matchAll(/import\(\s*['"](\.\/workbench-gallery(?:\.[^'"]+)?)['"]\s*\)/g)]
    .map(match => match[1])
  // Vite tries .mjs before .tsx, so an extensionless import silently bundles the Node driver.
  assert.deepEqual(browserSpecifiers, ['./workbench-gallery.tsx'],
    'renderer must explicitly import ./workbench-gallery.tsx')
  assert.equal(renderer.includes('./workbench-gallery.mjs'), false,
    'the Node screenshot driver must not enter the browser bundle')
  await access(resolve(here, 'workbench-gallery.tsx'))

  const driver = await read('run.mjs')
  assert.match(driver, /import\s*\{\s*captureGallery\s*\}\s*from\s*['"]\.\/workbench-gallery\.mjs['"]/,
    'the Node driver keeps its explicit .mjs import')
})

test('gallery keeps the actual composer in the page, never in the CDP reply', async () => {
  const window = {}
  const textarea = { value: 'unsent' }
  textarea.owner = textarea // A React-owned DOM node is not JSON data.
  let current = textarea
  const document = { querySelector(selector) { assert.equal(selector, '.ln-composer textarea'); return current } }
  const browser = { evaluate(expression) {
    const value = runInNewContext(expression, { window, document })
    return JSON.parse(JSON.stringify(value))
  } }
  await rememberGalleryEditor(browser)
  assert.equal(window.galleryEditor, textarea)
  current = null
  await assert.rejects(rememberGalleryEditor(browser), /composer missing/)
})

test('gallery focus return is measured against the original artifact card without page focus calls', async () => {
  const selector = '.ln-delivered-files .ln-artifact-card'
  const window = {}
  const card = {
    localName: 'button',
    isConnected: true,
    matches: value => value === selector,
    getAttribute: name => name === 'data-testid' ? 'artifact-card' : null,
    focus() { throw Error('gallery must not focus the card itself') }
  }
  card.owner = card // A React-owned DOM node is not JSON data.
  const other = {
    localName: 'button',
    getAttribute: name => name === 'data-testid' ? 'artifact-close' : null,
    focus() { throw Error('gallery must not focus another control') }
  }
  const document = {
    activeElement: other,
    querySelector(value) { assert.equal(value, selector); return card }
  }
  const replies = []
  const browser = {
    async evaluate(expression) {
      const value = runInNewContext(expression, { window, document })
      const reply = JSON.parse(JSON.stringify(value))
      assert.ok(['boolean', 'string'].includes(typeof reply), 'page replies must stay serializable primitives')
      replies.push(reply)
      return reply
    },
    async wait(expression) {
      if (!await this.evaluate(expression)) throw Error('Timed out: ' + expression)
    }
  }

  await rememberGalleryArtifactCard(browser, selector)
  assert.equal(window.galleryArtifactCard, card)
  assert.equal(replies[0], true)

  document.activeElement = card
  await expectGalleryArtifactFocus(browser, selector, 'desktop-reader-close')

  document.activeElement = other
  await assert.rejects(expectGalleryArtifactFocus(browser, selector, 'mobile-reader-close'), error => {
    assert.match(error.message, /mobile-reader-close/)
    assert.match(error.message, /active=button\[artifact-close\]/)
    assert.match(error.message, /cardFocused=false/)
    return true
  })

  card.isConnected = false
  await assert.rejects(expectGalleryArtifactFocus(browser, selector, 'mobile-reader-close'), /cardConnected=false/)

  card.isConnected = true
  const replacement = { ...card, isConnected: true }
  document.activeElement = replacement
  await assert.rejects(expectGalleryArtifactFocus(browser, selector, 'mobile-reader-close'), /cardFocused=false/)
})

test('gallery engine fixtures cannot start a real check or grant a device', async () => {
  // The scope test starts with a cold gallery. Do not share this fixture's module state.
  const { client, setGalleryMode } = await import('./fixture.ts?gallery-settings')
  await assert.rejects(client.request('runtime.status.get'), /Not provided/)
  setGalleryMode('single')
  const status = await client.request('runtime.status.get')
  assert.deepEqual(status.runtimeAvailability.map(row => row.status), ['ready', 'authentication_required', 'found_uninspected'])
  await assert.rejects(client.request('runtime.product.check', { runtimeKind: 'pi' }), /Not provided/)
  await assert.rejects(client.request('computer.agents.grant'), /Not provided/)
})

test('gallery previews only an explicit single-thread archive without enabling mutations', async () => {
  const { client, setGalleryMode } = await import('./fixture.ts?gallery-report')
  const id = { missionId: 'gallery-mission', artifactId: 'gallery-report' }
  setGalleryMode('single')
  assert.deepEqual(await client.request('missions.list'), [])
  await assert.rejects(client.request('loom.artifact.preview', id), /scope mismatch/)
  setGalleryMode('single', true)
  const [mission] = await client.request('missions.list')
  assert.equal(mission.threadId, 'single')
  const { bundles: [bundle] } = await client.request('loom.bundles.getMany', { missionIds: [mission.missionId] })
  assert.deepEqual(bundle.candidates[0].evidenceIds, [id.artifactId])
  const preview = await client.request('loom.artifact.preview', id)
  assert.match(preview.text, /交付前检查/)
  assert.equal(bundle.artifacts.artifacts[0].relativePath, preview.relativePath)
  await assert.rejects(client.request('loom.bundles.getMany', { missionIds: [id.missionId, 'other'] }), /scope mismatch/)
  await assert.rejects(client.request('loom.artifact.preview', { ...id, artifactId: 'other' }), /scope mismatch/)
  await assert.rejects(client.request('loom.artifact.preview', { ...id, missionId: 'other' }), /scope mismatch/)
  await assert.rejects(client.request('mcp.servers.setMembers', {}), /Not provided/)
  setGalleryMode('multi', true)
  assert.deepEqual(await client.request('missions.list'), [])
  await assert.rejects(client.request('loom.artifact.preview', id), /scope mismatch/)
})

test('gallery sessions have a stable recent clock and scoped, readable tool records', async () => {
  const { client, setGalleryMode } = await import('./fixture.ts')
  const page = 'agentRunExecution.page'
  const params = { threadId: 'single', agentRunId: 'run-live', beforeSequence: null, projection: 'blocks' }
  await assert.rejects(client.request(page, params), /scope mismatch/)
  for (const mode of ['single', 'multi']) {
    const now = Date.now()
    setGalleryMode(mode)
    const threadId = mode === 'single' ? 'single' : 'team'
    const open = () => client.request('threads.open', { threadId })
    const { agentRuns } = await open()
    assert.equal(agentRuns.length, mode === 'single' ? 1 : 2)
    assert.deepEqual((await open()).agentRuns, agentRuns)
    for (const run of agentRuns) {
      const started = Date.parse(run.startedAt)
      assert.ok(started >= now - 60_000 && started <= Date.now() - 60_000)
      const query = { ...params, threadId, agentRunId: run.id }
      const result = await client.request(page, query)
      assert.equal(result.threadId, threadId)
      assert.equal(result.agentRunId, run.id)
      assert.equal(result.blocks[0].evidence[0].agentRunId, run.id)
      assert.equal(result.blocks[0].toolCount, run.executionToolCount)
      assert.equal(result.throughSequence, run.executionEvidenceCount)
      const changes = await client.request('agentRunExecution.changes', { ...query, afterChangeSequence: result.throughChangeSequence })
      assert.deepEqual(changes.blocks, [])
      assert.equal(changes.nextAfterChangeSequence, run.executionEvidenceChangeSequence)
      await assert.rejects(client.request(page, { ...query, agentRunId: 'other' }), /scope mismatch/)
      await assert.rejects(client.request(page, { ...query, threadId: 'other' }), /scope mismatch/)
    }
  }
})
