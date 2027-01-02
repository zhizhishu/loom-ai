import { describe, expect, it } from 'vitest'
import { highlightCodeAst, highlightLinesSync, MAX_AST_LENGTH, type CodeLines } from './code-highlight'

const source = (rows: CodeLines) => rows.map(row => row.map(part => part.text).join('')).join('\n')
const scan = (code: string, lang: string) => highlightLinesSync(code.split('\n'), lang)

describe('first-frame code tokens', () => {
  it.each([
    ['ts typescript js javascript', 'const a = 1; // answer', 'keyword', 'const'],
    ['tsx jsx', 'return <Panel name="one" />', 'attr', 'name'],
    ['json', '{"name": "a\\\"b", "ok": true}', 'property', '"name"'],
    ['py python', 'def add(x): # hello', 'function', 'add'],
    ['rust rs', 'pub fn f(x: i32) -> i32 { x }', 'type', 'i32'],
    ['go', 'func main() { log("🌱") }', 'keyword', 'func'],
    ['sh bash zsh', 'echo "$USER" # shell', 'comment', '# shell'],
    ['html htm xml svg', '<svg viewBox="0 0 2 2"><g/></svg>', 'tag', '<svg'],
    ['css', 'p { color: #ABC; }', 'property', 'color'],
    ['sql', 'SELECT count(*) FROM posts -- note', 'keyword', 'SELECT'],
    ['yaml yml', 'port: 123 # integer', 'number', '123'],
    ['toml', 'host = "127.0.0.1"', 'string', '"127.0.0.1"'],
    ['diff patch', '-before\n+after', 'inserted', '+after'],
    ['md markdown', '# Heading\nInline `sum()`', 'string', '`sum()`']
  ])('decorates %s without consuming, inventing or escaping source text', (names, code, kind, text) => {
    for (const name of names.split(' ')) {
      const original = `\n${code}\n  \t😃 & < >  \r\n`
      const rows = scan(original, name.toUpperCase())
      expect(source(rows)).toBe(original)
      expect(rows.flat()).toContainEqual({ text, className: `ln-tok-${kind}` })
    }
  })

  it('handles incomplete delimiters, multiline comments, empty lines and escaped quotes', () => {
    const code = '/* begin\n\n"ignored" */ const message = "// \\"hi\\"";\n`streaming\n\tpartial\\'
    const rows = scan(code, 'ts')
    expect(source(rows)).toBe(code)
    expect(rows[2][0]).toEqual({ text: '"ignored" */', className: 'ln-tok-comment' })
    expect(rows[4][0].className).toBe('ln-tok-string')
    expect(scan('-gone', 'diff')[0][0].className).toBe('ln-tok-deleted')
    expect(scan('const a = 1', 'text')).toEqual([[{ text: 'const a = 1' }]])
  })

  it('enforces the per-line budget before scanning even an unfinished string', () => {
    const line = '"' + '\\'.repeat(999)
    expect(scan(line, 'js')[0][0].className).toBe('ln-tok-string')
    const rows = scan(`${line}!\nlet x = 2`, 'js')
    expect(rows[0]).toEqual([{ text: `${line}!` }])
    expect(rows[1][0].className).toBe('ln-tok-keyword')
  })
})

describe('lazy Lezer upgrade', () => {
  it('parses real TypeScript, slices multiline ranges and shares the cached result across aliases', async () => {
    const code = '\nconst n: number = 42; /* note\n\nend */\r\nconst s = `你好🌏\n!`;\n'
    const rows = await highlightCodeAst(code, 'ts')
    expect(rows).not.toBeNull()
    expect(source(rows!)).toBe(code)
    expect(rows![1]).toContainEqual({ text: '42', className: 'ln-tok-number' })
    expect(rows![3][0]).toEqual({ text: 'end */', className: 'ln-tok-comment' })
    expect(await highlightCodeAst(code, 'TypeScript')).toBe(rows)
  })

  it('leaves oversized lines alone even between parsed lines', async () => {
    const long = 'x'.repeat(1_001)
    const code = `const n = 12\n${long}\n// ok`
    const rows = await highlightCodeAst(code, 'js')
    expect(source(rows!)).toBe(code)
    expect(rows![1]).toEqual([{ text: long }])
    expect(rows![2][0].className).toBe('ln-tok-comment')
  })

  it('does not parse plain, unavailable or oversized input', async () => {
    expect(await highlightCodeAst('const n = 3', 'text')).toBeNull()
    expect(await highlightCodeAst('hello', 'zzzzzzzz')).toBeNull()
    expect(await highlightCodeAst('const a = 1\n'.repeat(MAX_AST_LENGTH / 10), 'ts')).toBeNull()
  })
})
