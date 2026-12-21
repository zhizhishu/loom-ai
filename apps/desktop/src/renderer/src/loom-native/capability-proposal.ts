import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'

export type McpProposal =
  | { transport: 'http'; url: string }
  | { transport: 'stdio'; command: string; args: string[] }

type ProposalDetails = { name: string; description: string; body: string }
export type CapabilityProposal = ProposalDetails & (
  | { kind: 'skill' | 'rule' | 'hook' }
  | { kind: 'mcp'; mcp: McpProposal }
)

const markdown = unified().use(remarkParse).use(remarkGfm).use(remarkMath)
const MAX_FENCE = 48_000
const MAX_PROPOSALS = 12
const unsafeText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u
function validText(value: unknown, max: number, multiline = false): value is string {
  return typeof value === 'string' && value.length <= max && Boolean(value.trim()) && !unsafeText.test(value)
    && (multiline || !/[\r\n\t]/u.test(value))
}
function onlyKeys(value: unknown, names: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.keys(value).every(k => names.includes(k))
}

function parseProposal(raw: string): CapabilityProposal | null {
  if (raw.length > MAX_FENCE) return null
  let p: unknown
  try { p = JSON.parse(raw) } catch { return null }
  if (!onlyKeys(p, ['kind','name','description','body','mcp']) || !validText(p.name, 120) || !validText(p.description, 400)) return null
  const name = p.name.trim()
  const description = p.description.trim()
  const body = p.body
  if (p.kind === 'skill' || p.kind === 'rule' || p.kind === 'hook') {
    return !('mcp' in p) && validText(body, 8000, true) ? { kind: p.kind, name, description, body } : null
  }
  if (p.kind !== 'mcp' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u.test(name)
    || (body !== undefined && body !== '' && !validText(body, 8000, true))) return null
  const m = p.mcp
  const common = { name, description, body: typeof body === 'string' ? body : '' }
  if (onlyKeys(m, ['transport','url']) && m.transport === 'http' && validText(m.url, 2048)) {
    try {
      const url = new URL(m.url)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null
    } catch { return null }
    return { ...common, kind: 'mcp', mcp: { transport: 'http', url: m.url.trim() } }
  }
  if (onlyKeys(m, ['transport','command','args']) && m.transport === 'stdio' && validText(m.command, 512)) {
    const args = m.args === undefined ? [] : m.args
    if (Array.isArray(args) && args.length <= 64 && args.every(arg => validText(arg, 1024))) {
      return { ...common, kind: 'mcp', mcp: { transport: 'stdio', command: m.command.trim(), args } }
    }
  }
  return null
}

/** Promote only complete, top-level fenced code nodes. Quoted examples, HTML,
 * nested lists, longer enclosing fences and incomplete streamed input remain text. */
export function parseCapabilityProposals(source: string): { cleanedMarkdown: string; proposals: CapabilityProposal[] } {
  if (source.length > 512_000 || !source.includes('loom-capability-proposal')) return { cleanedMarkdown: source, proposals: [] }
  const proposals: CapabilityProposal[] = []
  const kept: string[] = []
  let cursor = 0
  for (const node of markdown.parse(source).children) {
    if (node.type !== 'code' || node.lang !== 'loom-capability-proposal' || node.meta || proposals.length >= MAX_PROPOSALS) continue
    const start = node.position?.start.offset
    const end = node.position?.end.offset
    if (start === undefined || end === undefined || end - start > MAX_FENCE) continue
    const block = source.slice(start, end)
    const fence = /^(\x60{3,})loom-capability-proposal[ \t]*\r?\n/u.exec(block)
    const close = /\n {0,3}(\x60{3,})[ \t]*$/u.exec(block)
    if (!fence || !close || close[1].length < fence[1].length) continue
    const proposal = parseProposal(node.value)
    if (!proposal) continue
    proposals.push(proposal)
    kept.push(source.slice(cursor, start))
    cursor = end
  }
  return { cleanedMarkdown: kept.join('') + source.slice(cursor), proposals }
}
