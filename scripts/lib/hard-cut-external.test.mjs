import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

// B0 external-format freeze. This suite only proves that the pre-hard-cut samples
// are readable, complete and digest-pinned. It deliberately contains no
// assertion about the post-hard-cut reader/writer: negative acceptance of the new
// side belongs to B5/B7 and must not be implied by B0.
const ROOT = resolve(import.meta.dirname, '../fixtures/hard-cut-e13/external')
const UNHASHED_FIXTURE_FILES = new Set(['manifest.json', 'README.md', 'generate.mjs'])
const BASE_COMMIT = 'e13b6f8e35dcab611c76eeae90e44b29f50a7fe6'

const bytesOf = (relative) => readFile(join(ROOT, relative))
const textOf = async (relative) => readFile(join(ROOT, relative), 'utf8')
const jsonOf = async (relative) => JSON.parse(await textOf(relative))
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function listFiles(directory, prefix = '') {
  const rows = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) rows.push(...await listFiles(join(directory, entry.name), relative))
    else rows.push(relative)
  }
  return rows.sort()
}

function collectCallbacks(node, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) collectCallbacks(item, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (node.type === 'callback' && node.value && typeof node.value === 'object') out.push(node.value)
  for (const value of Object.values(node)) collectCallbacks(value, out)
  return out
}

function elementsByTag(node, tag, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) elementsByTag(item, tag, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (node.tag === tag) out.push(node)
  for (const value of Object.values(node)) elementsByTag(value, tag, out)
  return out
}

function decodeBase64Url(value) {
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
}

function unescapeHtml(value) {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&')
}

function everySha256(value, visit) {
  if (Array.isArray(value)) return value.forEach((item) => everySha256(item, visit))
  if (!value || typeof value !== 'object') return
  for (const [key, item] of Object.entries(value)) {
    if (key === 'sha256' || key === 'archive_sha256' || key === 'archiveSha256') visit(key, item)
    else everySha256(item, visit)
  }
}

test('the freeze manifest pins every sample and claims only what B0 can prove', async () => {
  const index = await jsonOf('manifest.json')
  assert.equal(index.fixture, 'hard-cut-e13')
  assert.equal(index.worker, 'external-formats-and-package-samples')
  assert.equal(index.schema, 'loom.hard-cut.external-freeze.v1')
  assert.equal(index.batch, 'B0')
  assert.deepEqual(index.claims.proves, [
    'old_samples_readable', 'sample_set_complete', 'sample_digests_fixed'
  ])
  for (const forbidden of ['new_side_rejects_old_samples', 'new_side_round_trip',
    'package_installability', 'runtime_or_upgrade_behavior']) {
    assert.ok(index.claims.does_not_prove.includes(forbidden), forbidden)
  }
  assert.equal(index.expected_after_hard_cut, 'declared_expectation_only_not_asserted_by_b0')
  assert.equal(index.baseline_commit, BASE_COMMIT)
  assert.ok(index.generated_by.commands.length >= 3)
  assert.match(index.generated_by.source_of_truth, /e13b6f8/u)
  assert.match(index.generated_by.not_produced_by, /no fabricated package digest/u)

  const listed = index.samples.map((file) => file.path)
  assert.equal(new Set(listed).size, listed.length, 'manifest lists a path twice')
  const onDisk = (await listFiles(ROOT)).filter((relative) => !UNHASHED_FIXTURE_FILES.has(relative))
  assert.deepEqual(onDisk, [...listed].sort())

  // Every sample declares what B5/B7 will judge. B0 asserts only that the
  // expectation is present and drawn from the documented vocabulary; it never
  // asserts that the expectation holds.
  const expectations = new Set(['old_card_invalid', 'old_action_values_not_emitted_or_accepted',
    'old_action_id_rejected', 'old_clipboard_payload_not_recognized', 'old_identity_historical',
    'old_package_metadata_historical', 'old_package_artifacts_historical'])
  for (const file of index.samples) {
    const bytes = await bytesOf(file.path)
    assert.equal(bytes.length, file.bytes, `${file.path}: byte size drifted`)
    assert.equal(digest(bytes), file.sha256, `${file.path}: digest drifted`)
    assert.ok(file.format_markers.length > 0, `${file.path}: no old-format marker recorded`)
    assert.ok(expectations.has(file.expected_after_hard_cut), `${file.path}: unknown expectation`)
    assert.ok(file.produced_by.length > 0, `${file.path}: no producing code recorded`)
    assert.deepEqual(file.asserted_by_b0, ['readable', 'digest_fixed', 'structure_complete'])
  }
  assert.deepEqual(new Set(index.samples.map((file) => file.expected_after_hard_cut)),
    new Set(['old_card_invalid', 'old_action_values_not_emitted_or_accepted',
      'old_action_id_rejected', 'old_clipboard_payload_not_recognized', 'old_identity_historical',
      'old_package_metadata_historical', 'old_package_artifacts_historical']))
  assert.equal(index.packages_registry, 'packages/packages.json')
})

test('frozen Feishu cards still carry the old rovaiAction callback contract', async () => {
  const emitted = new Set(['bind_project', 'start_quick_chat', 'refresh_projects'])
  const allowedKeys = new Set(['rovaiAction', 'pendingBindingId', 'expectedVersion', 'nonce', 'projectId'])
  const samples = {
    group: await jsonOf('feishu/project-selection-card-group.json'),
    topic: await jsonOf('feishu/project-selection-card-topic-empty.json')
  }
  for (const [name, card] of Object.entries(samples)) {
    assert.equal(card.schema, '2.0', `${name}: old card schema changed`)
    assert.equal(card.header.title.content, '选择 Rovai 项目')
    const callbacks = collectCallbacks(card)
    assert.ok(callbacks.length >= 2, `${name}: no callbacks frozen`)
    const identities = new Set()
    for (const value of callbacks) {
      assert.ok(emitted.has(value.rovaiAction), `${name}: unexpected action ${value.rovaiAction}`)
      for (const key of Object.keys(value)) assert.ok(allowedKeys.has(key), `${name}: extra key ${key}`)
      assert.match(value.pendingBindingId, /^rvpcb_[0-9a-f]{32}$/u)
      assert.equal(Number.isSafeInteger(value.expectedVersion), true)
      assert.ok(value.expectedVersion >= 1)
      assert.match(value.nonce, /^[0-9a-f]{32}$/u)
      if (value.rovaiAction !== 'bind_project') assert.equal('projectId' in value, false, name)
      identities.add(`${value.pendingBindingId}|${value.expectedVersion}|${value.nonce}`)
    }
    assert.equal(identities.size, 1, `${name}: pending identity drifted inside one card`)
    for (const value of callbacks) assert.ok(emitted.has(value.rovaiAction), `${name}: dropped action`)
  }

  // The group card is the full old sender surface; the empty topic card keeps only
  // the two button actions because there is nothing to select.
  const groupActions = new Set(collectCallbacks(samples.group).map((value) => value.rovaiAction))
  assert.deepEqual(groupActions, emitted)
  const topicActions = new Set(collectCallbacks(samples.topic).map((value) => value.rovaiAction))
  assert.deepEqual(topicActions, new Set(['start_quick_chat', 'refresh_projects']))

  const group = samples.group
  const projectOptions = elementsByTag(group, 'select_static').flatMap((select) => select.options)
  assert.equal(projectOptions.length, 2)
  for (const option of projectOptions) {
    assert.match(option.value, /^rvproj_[0-9a-f]{32}$/u)
    assert.ok(option.text.content.length > 0)
  }
  assert.equal(new Set(projectOptions.map((option) => option.value)).size, 2)
  const selectCallback = collectCallbacks(group).find((value) => value.rovaiAction === 'bind_project')
  assert.equal('projectId' in selectCallback, false, 'the selected project travels as the option value')

  const topic = samples.topic
  assert.equal(elementsByTag(topic, 'select_static').length, 0, 'empty list must not freeze a select')
  assert.equal(topic.header.template, 'orange')
  assert.match(elementsByTag(topic, 'markdown')[0].content, /当前没有可用项目/u)
  assert.match(elementsByTag(topic, 'markdown')[0].content, /刚才选择的项目已不可用/u)
})

test('the frozen action registry accounts for every old rovaiAction value', async () => {
  const registry = await jsonOf('feishu/legacy-action-values.json')
  const emitted = registry.emitted.map((row) => row.rovaiAction)
  assert.deepEqual(new Set(emitted), new Set(['bind_project', 'start_quick_chat', 'refresh_projects']))
  for (const row of registry.emitted) {
    assert.equal(row.requires.includes('pendingBindingId'), true, row.rovaiAction)
    assert.equal(row.requires.includes('expectedVersion'), true, row.rovaiAction)
    assert.equal(row.requires.includes('nonce'), true, row.rovaiAction)
  }
  const legacy = registry.acceptedLegacy.find((row) => row.rovaiAction === 'cancel_binding')
  assert.ok(legacy, 'cancel_binding must stay documented as legacy-only')
  assert.equal(legacy.emittedByOldSender, false)
  const known = new Set([...emitted, ...registry.acceptedLegacy.map((row) => row.rovaiAction)])
  assert.deepEqual(known, new Set(['bind_project', 'start_quick_chat', 'refresh_projects', 'cancel_binding']))

  // The registry and the frozen cards must agree; a mismatch means the sample set
  // stopped covering the whole old sender surface.
  const card = await jsonOf('feishu/project-selection-card-group.json')
  const cardActions = new Set(collectCallbacks(card).map((value) => value.rovaiAction))
  assert.deepEqual(cardActions, new Set(emitted))
})

test('old DingTalk cards keep rovai.v1. action ids that decode to the frozen payloads', async () => {
  const params = await jsonOf('dingtalk/project-card-params.json')
  assert.deepEqual(Object.keys(params).sort(),
    ['flowStatus', 'msgContent', 'msgTitle', 'staticMsgContent', 'sys_full_json_obj'])
  assert.equal(params.msgTitle, '选择 Rovai 项目')
  assert.equal(params.flowStatus, '2')
  assert.equal(params.msgContent, '')
  assert.match(params.staticMsgContent, /选择一个项目/u)

  const envelope = JSON.parse(params.sys_full_json_obj)
  assert.deepEqual(envelope.order, ['msgTitle', 'staticMsgContent', 'msgButtons'])
  const buttons = envelope.msgButtons
  assert.equal(buttons.length, 4)
  for (const button of buttons) {
    assert.equal(typeof button.text, 'string')
    assert.equal(button.request, true)
    assert.equal(button.url, undefined)
    assert.match(button.id, /^rovai\.v1\.[A-Za-z0-9_-]+$/u)
    assert.equal(button.id.startsWith('loom.v1.'), false)
  }

  const registry = await jsonOf('dingtalk/project-card-action-ids.json')
  assert.equal(registry.prefix, 'rovai.v1.')
  assert.equal(registry.buttons.length, buttons.length)
  for (const [index, row] of registry.buttons.entries()) {
    assert.equal(row.id, buttons[index].id, 'decoded row must describe the same card')
    assert.equal(row.title, buttons[index].text)
    assert.equal(row.prefix, 'rovai.v1.')
    assert.deepEqual(decodeBase64Url(row.id.slice('rovai.v1.'.length)), row.payload)
    assert.equal(typeof row.payload.pendingBindingId, 'string')
    assert.equal(Number.isSafeInteger(row.payload.expectedVersion), true)
    assert.equal(typeof row.payload.nonce, 'string')
    assert.ok(['bind', 'quick_chat', 'refresh'].includes(row.payload.action), row.payload.action)
  }
  assert.deepEqual(registry.buttons.map((row) => row.payload.action), ['bind', 'bind', 'quick_chat', 'refresh'])
  assert.equal(registry.buttons[2].payload.projectId, undefined, 'quick chat must not carry a project id')
  assert.equal(registry.buttons[3].payload.projectId, undefined, 'refresh must not carry a project id')

  // The old DingTalk bind payloads must reference the same projects the old Feishu
  // card offered, otherwise the frozen sample set is internally inconsistent.
  const feishu = await jsonOf('feishu/project-selection-card-group.json')
  const feishuProjects = new Set(elementsByTag(feishu, 'select_static')
    .flatMap((select) => select.options.map((option) => option.value)))
  const dingtalkProjects = new Set(registry.buttons
    .filter((row) => row.payload.action === 'bind').map((row) => row.payload.projectId))
  assert.deepEqual(dingtalkProjects, feishuProjects)
})

test('old copy-side HTML is the pre-hard-cut span with a decodable version-1 payload', async () => {
  const html = (await textOf('clipboard/structured-message.html')).replace(/\n$/u, '')
  const plain = (await textOf('clipboard/structured-message.txt')).replace(/\n$/u, '')
  const match = /^<span data-rovai-structured-camp-message-v1="([A-Za-z0-9+/=]+)" style="white-space: pre-wrap">([\s\S]*)<\/span>$/u.exec(html)
  assert.ok(match, 'the old copy-side HTML shape changed')
  const [, encoded, visible] = match
  const payload = decodeBase64Url(encoded)
  assert.equal(payload.version, 1)
  assert.ok(Array.isArray(payload.content) && payload.content.length > 0)

  const segmentText = (segment) => segment.kind === 'text' ? segment.text : segment.fallbackText
  for (const segment of payload.content) {
    assert.ok(['text', 'member_mention', 'all_members_mention', 'current_user_mention']
      .includes(segment.kind), segment.kind)
    assert.equal(typeof segmentText(segment), 'string')
  }
  assert.ok(payload.content.some((segment) => segment.kind !== 'text'),
    'a plain text run would not need the private payload')
  assert.deepEqual(new Set(payload.content.map((segment) => segment.kind)),
    new Set(['current_user_mention', 'text', 'member_mention', 'all_members_mention']))

  assert.equal(payload.content.map(segmentText).join(''), plain)
  assert.equal(unescapeHtml(visible), plain, 'visible text must stay the escaped plain text')
  assert.match(plain, /rovai:\/\/thread\/rvcamp_[0-7][0123456789abcdefghjkmnpqrstvwxyz]{25}/u)
  assert.match(plain, /^@墨/u)
  assert.match(plain, /@所有队员/u)
  // Escaping is part of the old format: markup characters in a reference title are
  // escaped plus HTML-escaped, so the sample proves the capture kept both layers.
  assert.match(plain, /\[发布复盘 \\\[r2\\\]\]/u)
})

test('the frozen samples come from the old encoders, not from a post-hard-cut one', async () => {
  const newMarkers = ['data-loom-structured-camp-message-v1', 'loomAction', 'loom.v1.', 'loom://thread/', 'data-loom-']
  const samples = [
    'feishu/project-selection-card-group.json',
    'feishu/project-selection-card-topic-empty.json',
    'feishu/legacy-action-values.json',
    'dingtalk/project-card-params.json',
    'dingtalk/project-card-action-ids.json',
    'clipboard/structured-message.html',
    'clipboard/structured-message.txt'
  ]
  for (const relative of samples) {
    const value = await textOf(relative)
    for (const marker of newMarkers) {
      assert.equal(value.includes(marker), false, `${relative} contains post-hard-cut marker ${marker}`)
    }
  }
  assert.match(await textOf('feishu/project-selection-card-group.json'), /rovaiAction/u)
  assert.match(await textOf('dingtalk/project-card-params.json'), /rovai\.v1\./u)
  assert.match(await textOf('clipboard/structured-message.html'), /data-rovai-structured-camp-message-v1/u)
})

test('the old package register is readable and marks the absent desktop package as missing', async () => {
  const manifestIndex = await jsonOf('manifest.json')
  const registry = await jsonOf('packages/packages.json')
  assert.equal(registry.schema, 'loom.hard-cut.external-packages.v1')
  assert.equal(registry.fixture, 'hard-cut-e13')
  assert.equal(registry.worker, 'external-formats-and-package-samples')
  assert.equal(registry.frozen_from.commit, BASE_COMMIT)
  assert.equal(registry.frozen_from.commit, manifestIndex.baseline_commit)
  const byId = new Map(registry.entries.map((entry) => [entry.id, entry]))
  for (const id of ['rovai-ai-npm-packages', 'rovai-personal-linux-x64-0.5.1',
    'rovai-server-linux-x64-0.5.1', 'rovai-desktop']) {
    assert.ok(byId.has(id), `missing package register entry: ${id}`)
  }

  for (const entry of registry.entries.filter((row) => row.status === 'present')) {
    if (entry.frozen_metadata === undefined) continue
    assert.ok(entry.frozen_metadata.length > 0, `${entry.id}: empty frozen metadata list`)
    for (const metadata of entry.frozen_metadata) {
      const bytes = await bytesOf(metadata.path)
      assert.equal(digest(bytes), metadata.sha256, `${entry.id}: ${metadata.path} drifted`)
    }
  }

  const personal = byId.get('rovai-personal-linux-x64-0.5.1')
  assert.match(personal.archive.sha256, /^[0-9a-f]{64}$/u)
  assert.ok(personal.archive.bytes > 0)
  assert.equal(personal.archive.path.endsWith('.tar.gz'), true)
  const serverDistribution = byId.get('rovai-server-linux-x64-0.5.1').distribution
  assert.equal(serverDistribution.archive_sha256, personal.archive.sha256)
  assert.equal(serverDistribution.archive_bytes, personal.archive.bytes)
  assert.equal(serverDistribution.archive_path, personal.archive.path)
  assert.match(personal.extracted_tree.candidate_manifest.sha256, /^[0-9a-f]{64}$/u)
  assert.ok(personal.extracted_tree.candidate_manifest.file_count > 0)

  const server = byId.get('rovai-server-linux-x64-0.5.1')
  const manifest = await jsonOf('packages/server-package-manifest.json')
  assert.equal(manifest.schemaVersion, 1)
  for (const [key, expected] of Object.entries(server.manifest_summary)) {
    if (key === 'file_count') assert.equal(Object.keys(manifest.files).length, expected)
    else assert.equal(manifest[key], expected, `manifest ${key} drifted`)
  }
  const manifestFiles = Object.entries(manifest.files)
  assert.equal(manifestFiles.length, server.manifest_summary.file_count)
  for (const [relative, sha256] of manifestFiles) {
    assert.match(sha256, /^[0-9a-f]{64}$/u, relative)
    assert.equal(relative.startsWith('/'), false, relative)
    assert.equal(relative.split('/').some((part) => part === '' || part === '.' || part === '..'), false, relative)
  }

  const packageInfo = Object.fromEntries((await textOf('packages/package-info.txt')).trimEnd()
    .split('\n').map((line) => line.split('=')))
  assert.equal(packageInfo.schema, '1')
  assert.equal(packageInfo.version, manifest.version)
  assert.equal(packageInfo.target, manifest.target)

  const rootPackage = await jsonOf('packages/root-package.json')
  const desktopPackage = await jsonOf('packages/desktop-package.json')
  const npm = byId.get('rovai-ai-npm-packages')
  assert.equal(rootPackage.name, npm.package_name)
  assert.equal(rootPackage.productName, npm.product_name)
  assert.equal(rootPackage.version, npm.version)
  assert.equal(rootPackage.main, 'out/main/index.js')
  assert.equal(desktopPackage.name, npm.desktop_package_name)
  assert.equal(desktopPackage.version, npm.desktop_package_version)

  // The one package that is genuinely absent must stay absent: no path, no digest,
  // no invented artifact, only the source-declared version and the search record.
  const desktop = byId.get('rovai-desktop')
  assert.equal(desktop.status, 'missing_not_available')
  assert.equal(desktop.version, null)
  assert.equal(desktop.target, null)
  assert.equal(desktop.commit, null)
  assert.equal(desktop.archive_path, null)
  assert.equal(desktop.archive_bytes, null)
  assert.equal(desktop.archive_sha256, null)
  assert.ok(desktop.reason.length > 40, 'a missing package needs an explicit reason')
  assert.equal(desktop.search.result, 'no_match')
  assert.ok(desktop.search.scopes.length > 0 && desktop.search.patterns.length > 0)
  assert.equal(desktop.declared_workspace_version, desktopPackage.version)
  assert.equal(desktop.declared_product_version, rootPackage.version)
  everySha256(desktop, (key, value) => {
    assert.equal(value, null, `desktop package must not carry a fabricated ${key}`)
  })
})

test('the registered offline archive is unchanged where the capture host still has it', async (t) => {
  const registry = await jsonOf('packages/packages.json')
  const personal = registry.entries.find((entry) => entry.id === 'rovai-personal-linux-x64-0.5.1')
  const archivePath = personal.archive.path
  if (!existsSync(archivePath)) {
    t.skip(`offline archive is not on this host: ${archivePath}`)
    return
  }
  const size = (await stat(archivePath)).size
  assert.equal(size, personal.archive.bytes)
  const hashed = await new Promise((resolveDigest, reject) => {
    const hash = createHash('sha256')
    createReadStream(archivePath)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolveDigest(hash.digest('hex')))
  })
  assert.equal(hashed, personal.archive.sha256)

  let archivedManifest
  try {
    archivedManifest = execFileSync('tar', ['-xzOf', archivePath, 'package/manifest.json'],
      { maxBuffer: 4 * 1024 * 1024 })
  } catch (error) {
    t.skip(`tar could not read the registered archive: ${error.message}`)
    return
  }
  assert.equal(digest(archivedManifest), digest(await bytesOf('packages/server-package-manifest.json')),
    'the frozen manifest.json must stay identical to the archived bytes')
})
