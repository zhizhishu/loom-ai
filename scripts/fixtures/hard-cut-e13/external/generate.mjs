#!/usr/bin/env node
// Regenerates the B0 external-format samples from the pinned pre-hard-cut source.
//
// Hard rule (see /home/ubuntu/loom-rename-batch-plan-e13b6f8.md, B0): old samples
// may only be produced by the OLD encoder. This script therefore reads the
// pinned commit object with `git show` / `git archive` instead of the working
// tree, so a post-hard-cut encoder can never silently "refresh" a sample.
//
// Usage:
//   node scripts/fixtures/hard-cut-e13/external/generate.mjs
//   ESBUILD_BIN=/path/to/esbuild node .../generate.mjs   # when node_modules is absent
//
// Requires: git, and esbuild (repo devDependency, or ESBUILD_BIN).
// Output: feishu/*.json, dingtalk/*.json, clipboard/* on every run.
//         packages/root-package.json and packages/desktop-package.json (verbatim
//         metadata from the pinned commit). The offline package snapshots
//         packages/server-package-manifest.json / packages/package-info.txt are
//         copied from the registered archive, never fabricated here; see README.md.
// After regenerating, refresh the sha256/bytes pins in manifest.json (the script
// prints the table) and re-read manifest.json against the new samples.
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const BASE_COMMIT = 'e13b6f8e35dcab611c76eeae90e44b29f50a7fe6'
const OUT = import.meta.dirname
const REPO = resolve(OUT, '../../../..')
const ESBUILD = process.env.ESBUILD_BIN ?? join(REPO, 'node_modules/.bin/esbuild')

function fail(message) {
  throw new Error(message)
}

function git(args, encoding = 'utf8') {
  const result = spawnSync('git', ['-C', REPO, ...args], { encoding, maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) fail(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout
}

const source = (path) => git(['show', `${BASE_COMMIT}:${path}`])

function sliceBetween(text, start, end) {
  const from = text.indexOf(start)
  if (from < 0) fail(`missing start marker: ${start}`)
  const to = text.indexOf(end, from + start.length)
  if (to < 0) fail(`missing end marker: ${end}`)
  return text.slice(from, to)
}

function transpile(code, label) {
  const result = spawnSync(ESBUILD, ['--loader=ts', '--format=esm', '--target=node22'], {
    input: code, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024
  })
  if (result.status !== 0) fail(`esbuild failed for ${label}: ${result.stderr}`)
  return result.stdout
}

async function loadModule(code, label, directory) {
  const file = join(directory, `${label}.mjs`)
  await writeFile(file, transpile(code, label))
  return import(pathToFileURL(file).href)
}

/** Old Feishu project-selection card encoder (Main process). */
function feishuModuleSource() {
  const channelSettings = source('apps/desktop/src/main/channel-settings.ts')
  return [
    'type ProjectCardOption = { projectId: string; displayName: string }',
    sliceBetween(channelSettings, 'function projectSelectionCard(', 'function deliveryCard('),
    'export { projectSelectionCard }'
  ].join('\n\n')
}

/** Old DingTalk card encoder and action-id codec (Main process). */
function dingtalkModuleSource() {
  const openApi = source('apps/desktop/src/main/dingtalk-open-api.ts')
  const channelSettings = source('apps/desktop/src/main/dingtalk-channel-settings.ts')
  return [
    sliceBetween(openApi, 'const DINGTALK_CARD_ACTION_PREFIX', 'export const MAX_DINGTALK_MEDIA_UPLOAD_BYTES'),
    sliceBetween(openApi, 'export type DingTalkCardButton', 'export function encodeDingTalkCardActionId('),
    sliceBetween(openApi, 'export function encodeDingTalkCardActionId(', 'function requiredString('),
    sliceBetween(channelSettings, 'export function projectCardParams(', 'export function executionCardParams(')
  ].join('\n\n')
}

/** Old structured message clipboard encoder (Renderer, bundles the real modules). */
async function clipboardModule(directory) {
  const tree = join(directory, 'old-src')
  await mkdir(tree, { recursive: true })
  const archive = spawnSync('git', ['-C', REPO, 'archive', BASE_COMMIT, '--',
    'apps/desktop/src/renderer/src/structured-message-clipboard.ts',
    'apps/desktop/src/renderer/src/thread-reference.ts',
    'packages/contracts/src'], { maxBuffer: 64 * 1024 * 1024 })
  if (archive.status !== 0) fail(`git archive failed: ${archive.stderr}`)
  const untar = spawnSync('tar', ['-x', '-C', tree], { input: archive.stdout, maxBuffer: 64 * 1024 * 1024 })
  if (untar.status !== 0) fail(`tar failed: ${untar.stderr}`)
  const entry = join(directory, 'clipboard-entry.ts')
  await writeFile(entry, [
    `export { createStructuredMessageClipboardData } from ${JSON.stringify(join(tree,
      'apps/desktop/src/renderer/src/structured-message-clipboard.ts'))}`
  ].join('\n'))
  const bundle = join(directory, 'clipboard.mjs')
  const built = spawnSync(ESBUILD, [entry, '--bundle', '--format=esm', '--platform=node',
    `--alias:@contracts=${join(tree, 'packages/contracts/src/index.ts')}`,
    `--outfile=${bundle}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (built.status !== 0) fail(`esbuild bundle failed: ${built.stderr}`)
  return import(pathToFileURL(bundle).href)
}

const hex32 = (seed) => createHash('sha256').update(seed).digest('hex')
const pendingBindingId = (seed) => `rvpcb_${hex32(`pending:${seed}`).slice(0, 32)}`
const nonce = (seed) => hex32(`nonce:${seed}`).slice(0, 32)
const projectId = (seed) => `rvproj_${hex32(`project:${seed}`).slice(0, 32)}`

const GROUP_BINDING = pendingBindingId('group-project-selection')
const GROUP_NONCE = nonce('group-project-selection')
const TOPIC_BINDING = pendingBindingId('topic-project-selection')
const TOPIC_NONCE = nonce('topic-project-selection')
const PROJECT_DESKTOP = projectId('desktop-rewrite')
const PROJECT_RELEASE = projectId('release-pipeline')

const PROJECT_OPTIONS = [
  { projectId: PROJECT_DESKTOP, displayName: '桌面端重构' },
  { projectId: PROJECT_RELEASE, displayName: '发布流水线' }
]

// A structurally valid pre-hard-cut Thread id (crockford, 25 characters).
const THREAD_ID = 'rvcamp_04t3n8c7b9d2e5f6g1h0j4k2px'
const AGENT_ID = 'agent_8fd1c2b3'

const CLIPBOARD_CONTENT = [
  { kind: 'current_user_mention', userId: 'local_user' },
  { kind: 'text', text: ' 请 ' },
  { kind: 'member_mention', agentId: AGENT_ID },
  { kind: 'text', text: ' 复核 ' },
  { kind: 'all_members_mention' },
  { kind: 'text', text: ' 的结论，参考 ' },
  { kind: 'thread_reference', threadId: THREAD_ID, titleAtSend: '发布复盘 [r2]' },
  { kind: 'text', text: '。' }
]
const CLIPBOARD_MEMBERS = [{ agentId: AGENT_ID, displayName: '代码评审', mentionable: true }]
const CURRENT_USER_NAME = '墨'

async function writeJson(relative, value) {
  const file = join(OUT, relative)
  await mkdir(resolve(file, '..'), { recursive: true })
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`)
  return relative
}

async function writeText(relative, value) {
  const file = join(OUT, relative)
  await mkdir(resolve(file, '..'), { recursive: true })
  await writeFile(file, value)
  return relative
}

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function main() {
  const work = await mkdtemp(join(tmpdir(), 'hard-cut-e13-external-'))
  try {
    const feishu = await loadModule(feishuModuleSource(), 'feishu-old-encoder', work)
    const dingtalk = await loadModule(dingtalkModuleSource(), 'dingtalk-old-encoder', work)
    const clipboard = await clipboardModule(work)

    const written = []
    const groupCard = feishu.projectSelectionCard({
      pendingBindingId: GROUP_BINDING,
      conversationKind: 'group',
      expectedVersion: 3,
      nonce: GROUP_NONCE,
      projectOptions: PROJECT_OPTIONS
    })
    written.push(await writeJson('feishu/project-selection-card-group.json', groupCard))

    const topicCard = feishu.projectSelectionCard({
      pendingBindingId: TOPIC_BINDING,
      conversationKind: 'topic',
      expectedVersion: 7,
      nonce: TOPIC_NONCE,
      projectOptions: [],
      notice: 'project_unavailable'
    })
    written.push(await writeJson('feishu/project-selection-card-topic-empty.json', topicCard))

    written.push(await writeJson('feishu/legacy-action-values.json', {
      note: 'Old sender action values. `emitted` is what the pre-hard-cut Feishu sender writes; '
        + '`acceptedLegacy` is still decoded by the old parser but is never emitted by it. '
        + 'This file records the old contract only; it makes no claim about the new side.',
      emitted: [
        {
          rovaiAction: 'bind_project',
          where: 'select_static callback',
          requires: ['pendingBindingId', 'expectedVersion', 'nonce'],
          note: 'The selected project travel as the select_static option value, not in the callback payload.'
        },
        {
          rovaiAction: 'start_quick_chat',
          where: 'quick-chat button',
          requires: ['pendingBindingId', 'expectedVersion', 'nonce'],
          forbids: ['projectId']
        },
        {
          rovaiAction: 'refresh_projects',
          where: 'refresh button',
          requires: ['pendingBindingId', 'expectedVersion', 'nonce'],
          forbids: ['projectId']
        }
      ],
      acceptedLegacy: [
        {
          rovaiAction: 'cancel_binding',
          emittedByOldSender: false,
          note: 'Only accepted by the old parser; no pre-hard-cut sender writes it.'
        }
      ]
    }))

    const dingtalkParams = dingtalk.projectCardParams({
      pendingBindingId: GROUP_BINDING,
      expectedVersion: 3,
      nonce: GROUP_NONCE,
      projectOptions: PROJECT_OPTIONS
    }, false)
    written.push(await writeJson('dingtalk/project-card-params.json', dingtalkParams))

    const buttons = JSON.parse(dingtalkParams.sys_full_json_obj).msgButtons
    const actionIds = buttons.map((button) => ({
      title: button.text,
      color: button.color,
      request: button.request,
      id: button.id,
      prefix: 'rovai.v1.',
      payload: dingtalk.decodeDingTalkCardActionId(button.id)
    }))
    written.push(await writeJson('dingtalk/project-card-action-ids.json', {
      note: 'Old DingTalk card action ids: `rovai.v1.` + base64url(JSON). `payload` is decoded '
        + 'with the old codec; it describes the old wire format only.',
      prefix: 'rovai.v1.',
      buttons: actionIds
    }))

    const structured = clipboard.createStructuredMessageClipboardData(
      CLIPBOARD_CONTENT, CLIPBOARD_MEMBERS, CURRENT_USER_NAME)
    if (!structured) fail('old clipboard encoder declined the fixture content')
    written.push(await writeText('clipboard/structured-message.html', `${structured.html}\n`))
    written.push(await writeText('clipboard/structured-message.txt', `${structured.text}\n`))

    written.push(await writeText('packages/root-package.json', source('package.json')))
    written.push(await writeText('packages/desktop-package.json', source('apps/desktop/package.json')))

    const rows = []
    for (const relative of written) {
      const bytes = await readFile(join(OUT, relative))
      rows.push({ path: relative, bytes: bytes.length, sha256: digest(bytes) })
    }
    console.log(JSON.stringify({ baseCommit: BASE_COMMIT, samples: rows }, null, 2))
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

await main()
