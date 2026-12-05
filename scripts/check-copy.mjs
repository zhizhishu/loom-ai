/**
 * LOOM's copy gate. An adapted port of Mikka's `scripts/check-copy.mjs`
 * (read-only snapshot `_artifacts/reference-repos/mikka-current`, HEAD
 * a7d2d4c8932a09993ccf1daa88065df73b000746, MIT; see docs/loom/mikka-LICENSE.md).
 * Run it with `node scripts/check-copy.mjs`; it exits non-zero and lists every
 * offender.
 *
 * Whether a sentence needs 「请」 depends on what the component renders next to
 * it (Mikka copy.md C-04), so this script does not guess with a regex. It
 * checks only what a script can decide for LOOM's catalog:
 *
 * - catalog integrity: the English catalog parses, has no duplicate top-level
 *   key, no whitespace-padded or empty key, no blank value, no Han character in
 *   a value, and every `{0}` placeholder in a Chinese key also appears in its
 *   English value (the script-decidable half of "no broken key, no missing
 *   translation"; static coverage of `t()`/`UiText` call sites belongs to
 *   interface-language-catalog.test.ts).
 * - C-02 colloquial words in the Chinese source string.
 * - C-03 apologies and interjections in the Chinese source string and in the
 *   English value.
 * - R-40 exclamation marks: interface text states, it does not exclaim.
 * - R-43 the worker that runs a thread is an Agent: no "harness" or 「执行器」.
 * - C-04 explicit lists: `retryTexts` are rendered beside a retry or matching
 *   action button, so they must not repeat the action as 「请重试」 /
 *   "try again"; `labelTexts` are button, label, placeholder and title strings,
 *   which never contain an imperative 「请」; `headlineTexts` are titles and
 *   headings, which name the place, never a greeting (Mikka R-44). Every listed
 *   string must still exist in the catalog. Add a string when you put it next
 *   to such a button or use it as such a label; remove it when that goes away.
 * - the glossary's machine-readable block still parses and still carries the
 *   terms `scripts/acceptance/wave3/ui-term-scan.mjs` is asserted to read.
 *
 * It does not check English contractions (Microsoft recommends them), 「请」 in
 * full sentences, whether a status line offers a next step, or the migration of
 * the interface terms themselves (the forbidden-term list in
 * docs/loom/ui-glossary.md owns that; this script keeps no second copy of it).
 * It also does not extract UI strings from source: ui-term-scan.mjs does that
 * with the repository's TypeScript AST, and a second hand-rolled parser here
 * would be a second source of truth.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const catalogPath = 'apps/desktop/src/renderer/src/locales/en.json'
const glossaryPath = 'docs/loom/ui-glossary.md'

const imperativeQing = /(?<![邀申])请(?!求)/
const zhRetry = /请.{0,12}(重试|再试)/
// Only a sentence-final "try again"/"retry" repeats the button; a descriptive
// "retry reloads only this section" is the status line C-04 asks for.
const enRetry = /(?:\bplease\s+)?\b(?:try again|retry)\b[.!]?$/i
const zhColloquial = /没能|没发出去|打不开了|[吧呢哦啊](?=[。！？!?，]|$)/
const zhApology = /抱歉|对不起|不好意思|哎呀|哎哟|请稍等|请稍候/
const enApology = /\b(sorry|oops|whoops|uh-oh|apologi[sz]e)\b/i
const greeting = /^(欢迎回来|欢迎|早上好|下午好|晚上好|你好)|^(welcome( back)?|good (morning|afternoon|evening)|hi|hey|hello)\b/i
const exclamation = /[!！]/
const workerTerm = /harness|执行器/i
const han = /[\u3400-\u9fff]/u
const placeholder = /\{\d+\}/g
const topLevelKey = /^  "((?:[^"\\]|\\.)*)":/gm
const withoutPlaceholders = value => value.replace(/\{\s*\w+/g, '{')

/** Strings rendered beside a retry or matching action button. */
const retryTexts = new Map([
  ['分享列表读取失败，请重试。', 'loom-native/my-shares.tsx:56 同组渲染「刷新」'],
  ['其他设置仍然可用；重试只重新加载这一区。', 'loom-native/SettingsPage.tsx:490 同块渲染「重试」'],
  ['导入已成功，但加入能力目录尚未完成。只重试登记，不重新导入。', 'loom-native/CapabilityLibrary.tsx:85 同块渲染「重试加入目录」'],
  ['重试前先检查已有成果，不重复外部操作。', 'loom-native/RunningActivity.tsx:328 「重试」按钮的 title']
])

/** Button, label, placeholder and title strings; these never carry an imperative 「请」. */
const labelTexts = new Map([
  ['重试', 'loom-native/SettingsPage.tsx:491'],
  ['重试加入目录', 'loom-native/CapabilityLibrary.tsx:85'],
  ['刷新', 'loom-native/my-shares.tsx:54'],
  ['写下审阅意见…', 'loom-native/ArtifactView.tsx:561 占位符']
])

/** Titles and headings; these name the place or period, never a greeting (Mikka R-44). */
const headlineTexts = new Map([
  ['欢迎来到 LOOM', 'loom-native/FirstRunOnboarding.tsx:228 h1'],
  ['待发送', 'loom-native/PendingInbox.tsx:59 对话框标题']
])

/** Exact values that trip a rule for a reason that is not a violation. */
const workerTermAllowlist = new Map([
  ['DeepSeek Harness 需要 0.1.5-rc.2 或更高版本。', '产品名 DeepSeek Harness，不是「执行器」的别名']
])

const problems = []
const report = (file, subject, rule, detail) => problems.push(`${file} ${subject}: ${rule} — ${detail}`)
const fail = message => {
  console.error(`Copy check failed: ${message}`)
  process.exit(2)
}

let catalogText
try {
  catalogText = readFileSync(resolve(root, catalogPath), 'utf8')
} catch {
  fail(`cannot read ${catalogPath}`)
}

let catalog
try {
  catalog = JSON.parse(catalogText)
} catch (error) {
  fail(`${catalogPath} is not valid JSON (${error.message})`)
}

const flatten = (node, path = [], out = new Map()) => {
  if (typeof node === 'string') out.set(path.join('.'), node)
  else if (node && typeof node === 'object') for (const [key, value] of Object.entries(node)) flatten(value, [...path, key], out)
  return out
}
const strings = flatten(catalog)

const duplicates = new Map()
for (const match of catalogText.matchAll(topLevelKey)) duplicates.set(match[1], (duplicates.get(match[1]) ?? 0) + 1)
for (const [key, count] of duplicates) if (count > 1) report(catalogPath, key, '顶层重复键', `${count} 次`)

for (const text of retryTexts.keys()) if (!strings.has(text)) report(catalogPath, text, 'retryTexts 中的键不存在', retryTexts.get(text))
for (const text of labelTexts.keys()) if (!strings.has(text)) report(catalogPath, text, 'labelTexts 中的键不存在', labelTexts.get(text))
for (const text of headlineTexts.keys()) if (!strings.has(text)) report(catalogPath, text, 'headlineTexts 中的键不存在', headlineTexts.get(text))

for (const [key, value] of strings) {
  if (key !== key.trim()) report(catalogPath, JSON.stringify(key), '键首尾有空白', value)
  if (!key.trim()) report(catalogPath, '""', '空键', value)
  if (!value.trim()) report(catalogPath, key, '空译文', JSON.stringify(value))
  if (han.test(value)) report(catalogPath, key, '英文值里出现汉字', value)
  const sourcePlaceholders = [...key.matchAll(placeholder)].map(([match]) => match).sort()
  const targetPlaceholders = [...value.matchAll(placeholder)].map(([match]) => match).sort()
  if (sourcePlaceholders.join('|') !== targetPlaceholders.join('|')) {
    report(catalogPath, key, '占位符与中文键不一致', value)
  }
  if (workerTermAllowlist.has(key)) {
    if (workerTermAllowlist.has(value)) report(catalogPath, key, 'R-43 白名单条目本身重叠', value)
  } else if (workerTerm.test(withoutPlaceholders(key)) || workerTerm.test(withoutPlaceholders(value))) {
    if (![...workerTermAllowlist.keys()].some(allowed => allowed === key || allowed === value)) {
      report(catalogPath, key, 'R-43 the worker is an Agent, not harness/执行器', value)
    }
  }
  if (zhColloquial.test(key)) report(catalogPath, key, 'C-02 口语化', value)
  if (zhApology.test(key)) report(catalogPath, key, 'C-03 道歉/客套', value)
  if (enApology.test(value)) report(catalogPath, key, 'C-03 apology or interjection', value)
  if (exclamation.test(key) || exclamation.test(value)) report(catalogPath, key, 'R-40 界面文字不用感叹号', value)
  if (retryTexts.has(key)) {
    if (zhRetry.test(key)) report(catalogPath, key, 'C-04 旁边已有重试按钮，文字不写「请重试」', retryTexts.get(key))
    if (enRetry.test(value)) report(catalogPath, key, 'C-04 retry button already rendered; drop "try again"', value)
  }
  if (labelTexts.has(key) && imperativeQing.test(key)) report(catalogPath, key, 'C-04 标签/按钮/占位符/标题里不写「请」', labelTexts.get(key))
  if (headlineTexts.has(key) && (greeting.test(key) || greeting.test(value))) {
    report(catalogPath, key, 'R-44 标题不写问候，写这里是什么', `${headlineTexts.get(key)} → ${value}`)
  }
}

let glossary
try {
  glossary = readFileSync(resolve(root, glossaryPath), 'utf8')
} catch {
  fail(`cannot read ${glossaryPath}`)
}
const blocks = [...glossary.matchAll(/```json\s*\n([\s\S]*?)\n```/g)].map(match => match[1])
let config
try {
  config = blocks.map(block => JSON.parse(block)).find(value => Array.isArray(value?.forbiddenTerms))
} catch (error) {
  fail(`${glossaryPath} 的禁用词 JSON 块无法解析 (${error.message})`)
}
if (!config) fail(`${glossaryPath} 缺少含 forbiddenTerms 的 JSON 块；ui-term-scan.mjs 会读不到词表`)
for (const term of ['runtime', '导出数据库快照']) {
  if (!config.forbiddenTerms.includes(term)) report(glossaryPath, 'forbiddenTerms', '词表被改动，禁区扫描器的既有断言会失败', term)
}
if (!Array.isArray(config.diagnosticAllowlist)) report(glossaryPath, 'diagnosticAllowlist', '缺失诊断白名单', '')

if (problems.length) {
  console.error(`Copy check failed: ${problems.length} string(s)\n`)
  for (const problem of problems) console.error(`- ${problem}`)
  console.error('\nCopy gate: every hit above is listed, including copy owned by other lines; see docs/loom/ui-glossary.md §3.')
  process.exit(1)
}
console.log('Copy check passed: catalog intact (no duplicate, padded, empty or mistranslated key), no colloquial or apologetic copy, no exclamation marks, Agent for the worker, retry/label/headline lists clean, glossary term block intact.')
