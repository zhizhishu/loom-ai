import type { LanguageDescription, LanguageSupport } from '@codemirror/language'

/** Both passes return text, never markup. Offsets (including Lezer's) are UTF-16. */
export type CodeToken = { text: string; className?: string }
export type CodeLines = CodeToken[][]
type Kind = 'keyword' | 'string' | 'comment' | 'number' | 'function' | 'type' | 'property' | 'operator' | 'tag' | 'attr' | 'inserted' | 'deleted'
const MAX_LINE = 1_000
export const MAX_AST_LENGTH = 80_000

const aliases = new Map(Object.entries({
  js: 'javascript', ts: 'typescript', py: 'python', rs: 'rust', sh: 'shell', bash: 'shell', zsh: 'shell',
  htm: 'html', svg: 'xml', yml: 'yaml', patch: 'diff', md: 'markdown'
}))
function languageName(language: string): string {
  const name = language.trim().toLowerCase()
  return aliases.get(name) ?? name
}

const words = (value: string) => new Set(value.split(' '))
const js = words('as async await break case catch class const continue debugger default delete do else enum export extends false finally for from function get if implements import in instanceof interface let new null of private protected public readonly return satisfies set static super switch this throw true try type typeof undefined var void while with yield abstract declare infer keyof namespace override')
const keywords = new Map([
  ['javascript', js], ['jsx', js], ['typescript', js], ['tsx', js],
  ['python', words('and as assert async await break case class continue def del elif else except False finally for from global if import in is lambda match None nonlocal not or pass raise return True try while with yield')],
  ['rust', words('as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self static struct super trait true type unsafe use where while')],
  ['go', words('break case chan const continue default defer else fallthrough false for func go goto if import interface map nil package range return select struct switch true type var')],
  ['shell', words('alias break case cd continue do done echo elif else esac exit export fi for function if in local printf read return set source then unset until while')],
  ['sql', words('add all alter and as asc begin between by case commit constraint create database default delete desc distinct drop else end except exists false foreign from full group having if in index inner insert into is join key left like limit not null offset on or order outer over primary references returning right rollback select set table then true union unique update values view when where with')],
  ['json', words('true false null')], ['yaml', words('true false null yes no')], ['toml', words('true false')]
])
const primitive = words('any bigint bool boolean byte char double error float float32 float64 i8 i16 i32 i64 int int8 int16 int32 int64 integer long never number object rune str string symbol u8 u16 u32 u64 uint usize unknown varchar')
const markups = words('html xml jsx tsx')
const slashComments = words('javascript jsx typescript tsx go rust')
const hashComments = words('python shell yaml toml')
const plain = (text: string): CodeToken[] => text ? [{ text }] : []
const token = (text: string, kind: Kind): CodeToken => ({ text, className: `ln-tok-${kind}` })

// Sticky expressions only inspect the cursor. A failed delimiter search consumes the
// rest of the line; an unfinished fence/string never retries at every character.
const identifier = /[a-zA-Z_$][\w$]*/y
const attribute = /[a-zA-Z_:][\w:.-]*/y
const keyName = /[a-zA-Z_-][\w.-]*/y
const number = /0[xX][\da-fA-F_]+|0[bB][01_]+|(?:[0-9][\d_]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y
const hexColor = /#[\da-fA-F]{3,8}\b/y
function at(pattern: RegExp, line: string, offset: number): string | undefined {
  pattern.lastIndex = offset
  return pattern.exec(line)?.[0]
}
function nextChar(line: string, offset: number) {
  while (offset < line.length && /\s/.test(line[offset])) offset++
  return line[offset]
}

type ScanState = { until?: string; inTag?: boolean }
function scanLine(line: string, lang: string, state: ScanState): CodeToken[] {
  if (line.length > MAX_LINE) {
    state.until = undefined
    state.inTag = false
    return plain(line)
  }
  if (lang === 'diff') {
    if (line.startsWith('+')) return [token(line, 'inserted')]
    if (line.startsWith('-')) return [token(line, 'deleted')]
    return /^(?:@@|diff |index )/.test(line) ? [token(line, 'comment')] : plain(line)
  }
  const md = lang === 'markdown', markup = markups.has(lang) || md
  const css = lang === 'css', config = lang === 'yaml' || lang === 'toml'
  const reserved = keywords.get(lang)
  if (!reserved && !markup && !css) return plain(line)
  if (md && !state.until && /^\s{0,3}#{1,6}\s/.test(line)) return [token(line, 'keyword')]
  if (lang === 'toml' && /^\s*\[/.test(line)) return [token(line, 'type')]

  const result: CodeToken[] = []
  let cursor = 0, start = 0
  function paint(end: number, kind: Kind) {
    if (start < cursor) result.push({ text: line.slice(start, cursor) })
    result.push(token(line.slice(cursor, end), kind))
    start = cursor = end
  }
  while (cursor < line.length) {
    const ch = line[cursor], next = line[cursor + 1]
    const block = state.until ?? (markup && line.startsWith('<!--', cursor) ? '-->'
      : (slashComments.has(lang) || css || lang === 'sql') && ch === '/' && next === '*' ? '*/' : '')
    if (block === '-->' || block === '*/') {
      const end = line.indexOf(block, cursor + (state.until ? 0 : block === '-->' ? 4 : 2))
      state.until = end < 0 ? block : undefined
      paint(end < 0 ? line.length : end + block.length, 'comment')
      continue
    }
    if (!state.until && markup) {
      if (ch === '<') {
        const name = at(attribute, line, cursor + (next === '/' || next === '!' ? 2 : 1))
        if (name) {
          state.inTag = true
          paint(attribute.lastIndex, 'tag')
          continue
        }
      }
      if (state.inTag && (ch === '>' || (ch === '/' && next === '>'))) {
        state.inTag = false
        paint(cursor + (ch === '/' ? 2 : 1), 'tag')
        continue
      }
      if (state.inTag && at(attribute, line, cursor)) { paint(attribute.lastIndex, 'attr'); continue }
      if (!state.inTag && (lang === 'html' || lang === 'xml' || (md && ch !== '`'))) { cursor++; continue }
    }
    if (!state.until && ((ch === '/' && next === '/' && slashComments.has(lang))
      || (ch === '#' && hashComments.has(lang) && (lang !== 'shell' || !cursor || /\s/.test(line[cursor - 1])))
      || (lang === 'sql' && ch === '-' && next === '-'))) {
      paint(line.length, 'comment')
      break
    }
    if (state.until || ch === '"' || ch === "'" || ch === '`') {
      // Rust lifetimes ('a, 'static) are not character literals.
      if (!state.until && lang === 'rust' && ch === "'" && at(identifier, line, cursor + 1) && line[identifier.lastIndex] !== "'") {
        paint(identifier.lastIndex, 'type')
        continue
      }
      const triple = (lang === 'python' || lang === 'toml') && line.startsWith(ch.repeat(3), cursor)
      const quote = state.until ?? (triple ? ch.repeat(3) : ch)
      let end = cursor + (state.until ? 0 : quote.length)
      while (end < line.length && !line.startsWith(quote, end)) end += line[end] === '\\' ? 2 : 1
      const closed = end < line.length
      state.until = !closed && (quote.length === 3 || (quote === '`' && !md) || state.inTag) ? quote : undefined
      end = closed ? end + quote.length : line.length
      const property = closed && (lang === 'json' || reserved === js || config) && nextChar(line, end) === ':'
      paint(end, property ? 'property' : 'string')
      continue
    }
    if (css && ch === '#' && at(hexColor, line, cursor)) { paint(hexColor.lastIndex, 'number'); continue }
    if (at(number, line, cursor)) { paint(number.lastIndex, 'number'); continue }
    const pattern = css || config ? keyName : identifier
    const word = at(pattern, line, cursor)
    if (word) {
      const end = cursor + word.length, after = nextChar(line, end)
      const key = lang === 'sql' || lang === 'yaml' ? word.toLowerCase() : word
      if ((after === ':' && (config || css)) || (lang === 'toml' && after === '=') || line[cursor - 1] === '.') paint(end, 'property')
      else if (reserved?.has(key)) paint(end, 'keyword')
      else if (after === '(' || (lang === 'rust' && after === '!')) paint(end, 'function')
      else if (css && (after === '{' || line[cursor - 1] === '#')) paint(end, 'tag')
      else if (reserved && (primitive.has(key) || /^[A-Z]/.test(word) && lang !== 'sql')) paint(end, 'type')
      else cursor = end
      continue
    }
    if (/[=+*/%<>!&|^~?-]/.test(ch)) paint(cursor + 1, 'operator')
    else cursor++
  }
  if (start < line.length) result.push({ text: line.slice(start) })
  return result
}

/** Scan just the mounted prefix of a folded/streaming block. No parser imports here. */
export function highlightLinesSync(lines: readonly string[], language: string): CodeLines {
  const state: ScanState = {}, name = languageName(language)
  return lines.map(line => scanLine(line, name, state))
}

function tokenStyle({ tagHighlighter, tags: t }: typeof import('@lezer/highlight')) {
  return tagHighlighter([
    { tag: [t.keyword, t.bool, t.null, t.heading], class: 'ln-tok-keyword' },
    { tag: [t.string, t.regexp, t.attributeValue, t.link], class: 'ln-tok-string' },
    { tag: [t.comment, t.meta], class: 'ln-tok-comment' },
    { tag: t.number, class: 'ln-tok-number' },
    { tag: [t.function(t.variableName), t.function(t.propertyName)], class: 'ln-tok-function' },
    { tag: [t.typeName, t.className, t.namespace], class: 'ln-tok-type' },
    { tag: t.propertyName, class: 'ln-tok-property' },
    { tag: t.operator, class: 'ln-tok-operator' },
    { tag: [t.tagName, t.angleBracket], class: 'ln-tok-tag' },
    { tag: t.attributeName, class: 'ln-tok-attr' },
    { tag: t.deleted, class: 'ln-tok-deleted' },
    { tag: t.inserted, class: 'ln-tok-inserted' }
  ])
}

const supports = new Map<LanguageDescription, Promise<LanguageSupport>>()
const recent = new Map<string, Promise<CodeLines | null>>()
async function parseLines(code: string, language: string): Promise<CodeLines | null> {
  const lines = code.split('\n')
  if (!lines.some(line => line.length && line.length <= MAX_LINE)) return null
  const [{ LanguageDescription }, { languages }, lezer] = await Promise.all([
    import('@codemirror/language'), import('@codemirror/language-data'), import('@lezer/highlight')
  ])
  const description = LanguageDescription.matchLanguageName(languages, language, true)
  if (!description) return null
  let loading = supports.get(description)
  if (!loading) {
    loading = description.load().catch(error => { supports.delete(description); throw error })
    supports.set(description, loading)
  }
  const { language: { parser } } = await loading
  const rows: CodeLines = lines.map(line => line.length > MAX_LINE ? plain(line) : [])
  // Lezer emits ordered, non-overlapping runs, but skips plain text and may span
  // newlines (block comments, templates). Walk both gaps and runs exactly once.
  let row = 0, offset = 0, lineEnd = lines[0].length
  function append(to: number, className?: string) {
    while (offset < to) {
      if (offset === lineEnd) {
        offset++
        lineEnd = offset + lines[++row].length
        continue
      }
      const end = Math.min(to, lineEnd)
      if (lines[row].length <= MAX_LINE) rows[row].push({ text: code.slice(offset, end), className })
      offset = end
    }
  }
  lezer.highlightTree(parser.parse(code), tokenStyle(lezer), (from, to, style) => {
    append(from)
    append(to, style)
  })
  if (!offset) return null
  append(code.length)
  return rows
}

/** Share in-flight parses as well as the 64 most recently used results. A failed
 * chunk load must not poison future attempts or replace the synchronous colours. */
export function highlightCodeAst(code: string, language: string): Promise<CodeLines | null> {
  const name = languageName(language)
  if (!code || code.length > MAX_AST_LENGTH || !name || name === 'text' || name === 'plaintext') return Promise.resolve(null)
  const key = `${name.length}:${name}${code}`
  const cached = recent.get(key)
  if (cached) recent.delete(key)
  const pending = cached ?? parseLines(code, name).catch(() => null).then(rows => {
    if (!rows && recent.get(key) === pending) recent.delete(key)
    return rows
  })
  recent.set(key, pending)
  if (recent.size > 64) recent.delete(recent.keys().next().value!)
  return pending
}
