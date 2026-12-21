// @vitest-environment happy-dom
import { act, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ThreadClient } from '../camp-client'
import { AgentMarkdown } from './AgentMarkdown'
import { ChatCapabilityProposalCard } from './ChatCapabilityProposalCard'
import { parseCapabilityProposals, type CapabilityProposal } from './capability-proposal'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const fence = (p: unknown) => ['```loom-capability-proposal', JSON.stringify(p), '```'].join('\n')
const details = { name: 'brief', description: 'Short responses', body: 'Start with the answer.' }
const rule: CapabilityProposal = { ...details, kind: 'rule' }
const skill: CapabilityProposal = { ...details, kind: 'skill' }
const hook: CapabilityProposal = { ...details, kind: 'hook', body: '{"event":"notify"}' }
const mcp: CapabilityProposal = { ...details, kind: 'mcp', mcp: { transport: 'http', url: 'https://example.com/mcp' } }
const roots: Root[] = []
afterEach(() => { act(() => roots.splice(0).forEach(root => root.unmount())); document.body.replaceChildren() })
async function mount(el: ReactElement) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  roots.push(root)
  await act(async () => root.render(el))
  return host
}
function button(host: HTMLElement, label: string) {
  const b = [...host.querySelectorAll('button')].find(node => node.textContent === label)
  if (!b) throw Error('Button not found: ' + label)
  return b
}
function ctx(request: ReturnType<typeof vi.fn>) {
  return { client: { request } as unknown as ThreadClient, agentId: 'a', agentName: 'Nova', onApplied: vi.fn() }
}

describe('chat proposal fences', () => {
  it('extracts all four kinds, leaving surrounding Markdown intact', () => {
    const all = [skill, rule, hook, mcp]
    const { cleanedMarkdown, proposals } = parseCapabilityProposals(['before', ...all.map(fence), 'after'].join('\n\n'))
    expect(proposals).toEqual(all)
    expect(cleanedMarkdown.trim()).toMatch(/^before\s+after$/)
  })
  it('never promotes unclosed, nested, invalid, oversized or privilege-bearing data', () => {
    for (const text of [fence(rule).slice(0, -3), '````text\n' + fence(rule) + '\n````', fence(rule).replace(/^/gm,'> '), '\u0024\u0024\n' + fence(rule) + '\n\u0024\u0024',
      fence(rule).replace('{','{broken'), fence({ ...rule, kind:'other' }), fence({ ...hook, reviewedHooks:[] }),
      fence({ ...skill, body:'x'.repeat(8001) }), fence({ ...mcp, mcp:{ transport:'http', url:'file:///local' } }),
      fence({ ...mcp, mcp:{ transport:'stdio', command:'tool', args:[2] } })]) {
      expect(parseCapabilityProposals(text)).toEqual({ cleanedMarkdown:text, proposals:[] })
    }
  })
  it('keeps source inert without an assistant context or while streaming', async () => {
    const request = vi.fn(), context = ctx(request)
    for (const el of [<AgentMarkdown text={fence(rule)}/>, <AgentMarkdown text={fence(rule)} proposalContext={context} isStreaming/>]) {
      const host = await mount(el)
      expect(host.querySelector('[aria-label="能力提案"]')).toBeNull()
    }
    const ready = await mount(<AgentMarkdown text={fence(rule)} proposalContext={context}/>)
    expect(ready.querySelector('[aria-label="能力提案"]')).not.toBeNull()
    expect(request).not.toHaveBeenCalled()
  })
})

describe('explicit user decisions', () => {
  it('sends the edited body to skills.create once without assigning', async () => {
    const request = vi.fn().mockResolvedValue({ id:'library:s', skillId:'s' })
    const context = ctx(request)
    const host = await mount(<ChatCapabilityProposalCard proposal={skill} context={context}/>)
    expect(request).not.toHaveBeenCalled()
    const area = host.querySelector('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(area,'edited')
      area.dispatchEvent(new Event('input',{ bubbles:true }))
    })
    const save = button(host,'仅存总库')
    await act(async () => { save.click(); save.click() })
    expect(request.mock.calls).toEqual([['skills.create',{ ...details, body:'edited' }]])
    expect(host.textContent).toContain('已保存到总库')
    expect(context.onApplied).toHaveBeenCalledTimes(1)
  })

  it.each([skill,rule])('saves $kind then changes only the new selection on the issuing assistant', async proposal => {
    const isSkill = proposal.kind === 'skill'
    const id = isSkill ? 'library:s' : 'r'
    const target = { kind:proposal.kind, id, selected:false, risk:null }
    const other = { kind:'rule', id:'kept', selected:true, risk:null }
    const catalog = { agentId:'a', revision:'v1', items:[other,target] }
    const request = vi.fn()
      .mockResolvedValueOnce(isSkill ? { id, skillId:'s' } : { id, kind:'rule' })
      .mockResolvedValueOnce(catalog).mockResolvedValueOnce({ ...catalog, items:[other,{ ...target, selected:true }] })
    const context = ctx(request)
    const host = await mount(<ChatCapabilityProposalCard proposal={proposal} context={context}/>)
    await act(async () => button(host,'保存并启用').click())
    expect(request.mock.calls[0]).toEqual(isSkill ? ['skills.create', details]
      : ['members.capabilityCatalog.putItem', { kind:'rule', name:'brief', note:details.description, body:details.body, scope:'cloud', toolNames:[] }])
    expect(request.mock.calls.slice(1)).toEqual([['members.capabilityCatalog.get',{ agentId:'a' }],['members.capabilityCatalog.set',{
      agentId:'a', expectedRevision:'v1', acknowledgeHighRisk:false, reviewedHooks:[],
      selections:[{ kind:'rule',id:'kept',selected:true },{ kind:proposal.kind,id,selected:true }]
    }]])
    expect(host.textContent).toContain('已保存并启用给 Nova')
  })

  it('does not repeat creation or claim enabled if assignment fails', async () => {
    const request = vi.fn().mockResolvedValueOnce({ id:'r', kind:'rule' })
      .mockResolvedValueOnce({ agentId:'a', revision:'v1', items:[{ kind:'rule',id:'r',selected:false }] })
      .mockRejectedValueOnce(new Error('conflict'))
    const host = await mount(<ChatCapabilityProposalCard proposal={rule} context={ctx(request)}/>)
    await act(async () => button(host,'保存并启用').click())
    expect(request).toHaveBeenCalledTimes(3)
    expect(host.textContent).toContain('已存总库，但未能确认给 Nova 启用')
    expect(host.querySelector('button')).toBeNull()
  })

  it('never assigns to a mismatched assistant and requires a known target to enable', async () => {
    const request = vi.fn().mockResolvedValueOnce({ id:'r', kind:'rule' })
      .mockResolvedValueOnce({ agentId:'other', revision:'v1', items:[{ kind:'rule',id:'r',selected:false }] })
    const context = ctx(request)
    const orphan = await mount(<ChatCapabilityProposalCard proposal={rule} context={{ ...context, agentId:null }}/>)
    expect(button(orphan,'保存并启用').disabled).toBe(true)
    const host = await mount(<ChatCapabilityProposalCard proposal={rule} context={context}/>)
    await act(async () => button(host,'保存并启用').click())
    expect(request).toHaveBeenCalledTimes(2)
    expect(host.textContent).toContain('未能确认')
  })

  it('adds a Hook without review, approval, execution or assignment', async () => {
    const request = vi.fn().mockResolvedValue({ id:'h', kind:'hook' })
    const host = await mount(<ChatCapabilityProposalCard proposal={hook} context={ctx(request)}/>)
    expect(request).not.toHaveBeenCalled()
    expect(host.textContent).toContain(hook.body)
    await act(async () => button(host,'确认添加').click())
    expect(request.mock.calls).toEqual([['members.capabilityCatalog.putItem',{
      kind:'hook',name:hook.name,note:hook.description,body:hook.body,scope:'cloud',toolNames:[]
    }]])
    expect(host.textContent).toContain('尚未批准执行')
  })

  it.each([mcp, { ...details, kind:'mcp' as const, mcp:{ transport:'stdio' as const, command:'sample', args:['one two'] } }])(
    'creates a disabled MCP connection only after its address/command is displayed and confirmed', async p => {
      const request = vi.fn().mockResolvedValueOnce({ servers:[], configDigest:'v1' }).mockResolvedValueOnce({ status:'ok',configDigest:'v2',config:{} })
      const host = await mount(<ChatCapabilityProposalCard proposal={p} context={ctx(request)}/>)
      expect(request).not.toHaveBeenCalled()
      expect(host.textContent).toContain(p.mcp.transport === 'http' ? 'https://example.com/mcp' : '["sample","one two"]')
      await act(async () => button(host,'确认添加').click())
      expect(request.mock.calls.map(call => call[0])).toEqual(['mcp.config.get','mcp.servers.create'])
      expect(request.mock.calls[1][1]).toMatchObject({ expectedConfigDigest:'v1', executionLocation:p.mcp.transport === 'http' ? 'host' : 'node' })
      expect(host.textContent).toContain('尚未启用')
    })
})
