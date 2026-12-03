// UI extraction follows interface-language-catalog.test.ts, using the existing
// TypeScript dependency. Mikka's check-copy.mjs was consulted, not copied: its
// messages-only checks cannot distinguish LOOM UI strings from code or locate JSX.
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const scanDirectories = [
  'apps/web/src',
  'apps/desktop/src/renderer/src/loom-native',
  'apps/desktop/src/renderer/src/locales'
]
const uiCalls = new Map([
  ['t', 0], ['uiAttribute', 0], ['translateUi', 1], ['localizedChannelCopy', 0],
  ['localError', 1], ['setupError', 1]
])
const uiAttributes = new Set(['aria-label', 'aria-description', 'title', 'placeholder', 'alt', 'label', 'description'])
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function readConfig(markdown) {
  const blocks = [...markdown.matchAll(/```json\s*\n([\s\S]*?)\n```/g)]
  const config = blocks.map(match => JSON.parse(match[1])).find(value => Array.isArray(value.forbiddenTerms))
  if (!config?.forbiddenTerms.length || config.forbiddenTerms.some(term => typeof term !== 'string' || !term.trim())) {
    throw new Error('Glossary must contain nonempty forbiddenTerms')
  }
  if (!Array.isArray(config.diagnosticAllowlist)) throw new Error('Missing diagnosticAllowlist')
  for (const entry of config.diagnosticAllowlist) {
    if (typeof entry.file !== 'string' || !/\.(?:[cm]?[jt]sx?|json)$/.test(entry.file)
      || /[\\*?]/.test(entry.file) || entry.file.startsWith('/') || entry.file.includes(':')
      || entry.file.split('/').some(part => !part || part === '..' || part === '.')
      || !entry.reason?.trim()
      || !['file', 'diagnostic-details'].includes(entry.scope)
      || (entry.scope === 'diagnostic-details' && (typeof entry.text !== 'string' || !entry.text.trim()))) {
      throw new Error('Diagnostic exceptions require an exact relative file, reason and explicit scope/text')
    }
  }
  return config
}

export function termPattern(term) {
  // English words must not match identifiers (runtimeKind, NodeJS, host_name).
  const start = /^[A-Za-z0-9_]/.test(term) ? '(?<![A-Za-z0-9_])' : ''
  const end = /[A-Za-z0-9_]$/.test(term) ? '(?![A-Za-z0-9_])' : ''
  return new RegExp(`${start}${escapeRegex(term)}${end}`, 'gi')
}

function diagnosticSummary(summary, source) {
  const phrases = []
  const phrase = node => {
    if (!node) return
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) phrases.push(node.text.trim())
    else if (ts.isJsxExpression(node)) phrase(node.expression)
    else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && uiCalls.has(node.expression.text)) phrase(node.arguments[uiCalls.get(node.expression.text)])
    else if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node
      if (opening.tagName.getText(source) === 'UiText') {
        const zh = opening.attributes.properties.find(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(source) === 'zh')
        phrase(zh?.initializer)
      } else if (ts.isJsxElement(node)) node.children.forEach(phrase)
    }
  }
  summary.children.forEach(phrase)
  return ['诊断详情', 'Diagnostic details'].includes(phrases.join(''))
}

function insideDiagnosticDetails(node, source) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (!ts.isJsxElement(parent) || parent.openingElement.tagName.getText(source) !== 'details') continue
    return parent.children.some(child => ts.isJsxElement(child)
      && child.openingElement.tagName.getText(source) === 'summary' && diagnosticSummary(child, source))
  }
  return false
}

export function extractUiStrings(file, text) {
  const json = file.endsWith('.json')
  if (json) JSON.parse(text) // Fail closed on malformed catalogs.
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
    json ? ts.ScriptKind.JSON : /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  if (source.parseDiagnostics.length) throw new Error(`Cannot parse ${file}: ${source.parseDiagnostics[0].messageText}`)
  const strings = new Map()
  const add = (node, value = node.text) => {
    const start = node.getStart(source)
    strings.set(start, {
      text: value, start, raw: node.getText(source),
      diagnostic: !json && insideDiagnosticDetails(node, source)
    })
  }
  // Only static branches of a known UI expression; never resolve identifiers,
  // inspect arbitrary function arguments, or scan a source file's every string.
  const staticText = node => {
    if (!node) return
    if (ts.isStringLiteralLike(node)) add(node)
    else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) staticText(node.expression)
    else if (ts.isConditionalExpression(node)) {
      staticText(node.whenTrue); staticText(node.whenFalse)
    } else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
      staticText(node.left); staticText(node.right)
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) staticText(node.right)
    else if (ts.isTemplateExpression(node)) {
      add(node.head)
      for (const span of node.templateSpans) { staticText(span.expression); add(span.literal) }
    }
  }
  const jsonValues = node => {
    if (ts.isPropertyAssignment(node)) jsonValues(node.initializer)
    else if (ts.isStringLiteral(node)) add(node)
    else ts.forEachChild(node, jsonValues)
  }
  const visit = node => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && uiCalls.has(node.expression.text)) {
      staticText(node.arguments[uiCalls.get(node.expression.text)])
    }
    if (ts.isJsxText(node) && node.text.trim()) add(node)
    if (ts.isJsxExpression(node) && node.parent && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) staticText(node.expression)
    if (ts.isJsxAttribute(node)) {
      const name = node.name.getText(source)
      const uiText = name === 'zh' && node.parent.parent.tagName?.getText(source) === 'UiText'
      if (uiText || uiAttributes.has(name)) {
        const value = node.initializer
        if (value && ts.isJsxExpression(value)) staticText(value.expression)
        else if (value && ts.isStringLiteral(value)) add(value)
      }
    }
    ts.forEachChild(node, visit)
  }
  if (json) jsonValues(source)
  else visit(source)
  return [...strings.values()].map(value => ({ ...value,
    lineAt: index => source.getLineAndCharacterOfPosition(value.start + index).line + 1
  }))
}

export function scanText(file, text, config) {
  const findings = []
  const exceptions = config.diagnosticAllowlist.filter(entry => entry.file === file)
  if (exceptions.some(entry => entry.scope === 'file')) return findings
  for (const value of extractUiStrings(file, text)) {
    if (value.diagnostic && exceptions.some(entry => entry.scope === 'diagnostic-details' && entry.text === value.text)) continue
    for (const term of config.forbiddenTerms) {
      const matches = [...value.text.matchAll(termPattern(term))]
      const rawMatches = [...value.raw.matchAll(termPattern(term))]
      matches.forEach((match, index) => findings.push({ file,
        line: value.lineAt(rawMatches[index]?.index ?? 0), term, text: value.text.trim()
      }))
    }
  }
  return findings
}

export function reportFindings(findings, log = console.log) {
  for (const hit of findings) log(`${hit.file}:${hit.line}: forbidden ${JSON.stringify(hit.term)} — ${JSON.stringify(hit.text)}`)
  log(`UI terminology scan: ${findings.length} hit(s). Deferred/legacy hits remain failures; no automatic baseline.`)
  return findings.length ? 1 : 0
}

function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    if (entry.name.startsWith('.') || entry.name === '_secrets' || entry.name === 'node_modules') return []
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return filesUnder(path)
    return entry.isFile() && /\.(?:[cm]?[jt]sx?|json)$/.test(entry.name)
      && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name) ? [path] : []
  })
}

export function main() {
  const config = readConfig(readFileSync(join(root, 'docs/loom/ui-glossary.md'), 'utf8'))
  const findings = scanDirectories.flatMap(directory => filesUnder(join(root, directory)))
    .flatMap(path => scanText(relative(root, path).replaceAll('\\', '/'), readFileSync(path, 'utf8'), config))
  return reportFindings(findings)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main() }
  catch (error) { console.error(`UI terminology scan error: ${error.message}`); process.exitCode = 2 }
}
