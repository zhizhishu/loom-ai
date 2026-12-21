// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import type { CapabilityItem } from '../member-catalog-model'
import type { AgentProfile } from './types'
import { AssistantCapabilityEditor } from './AssistantCapabilityEditor'

let host: HTMLElement
let root: Root
const request = vi.fn()
const environment = { client: { request } } as unknown as BusinessEnvironment
const agent = { agentId: 'a', displayName: 'Alice' } as AgentProfile
const rule: CapabilityItem = { id: 'r', name: 'Evidence', kind: 'rule', selected: false, note: '', source: '规则目录',
  scope: 'cloud', risk: null, origin: null, toolNames: ['review'] }
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div'); document.body.append(host); root = createRoot(host); request.mockReset()
})
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals() })
const click = async (el: HTMLElement) => { await act(async () => el.click()) }
const button = (label: string, parent: ParentNode = host) =>
  Array.from(parent.querySelectorAll<HTMLButtonElement>('button')).find(el => el.textContent === label)!
async function render(items: CapabilityItem[]) {
  const catalog = { agentId: 'a', items, revision: 'current', runtime: null }
  request.mockImplementation(async (method: string) => {
    if (method === 'members.capabilityCatalog.get') return catalog
    if (method === 'members.capabilityCatalog.set') return { ...catalog, revision: 'next', items: items.map(item => ({ ...item, selected: true })) }
    if (method === 'skills.list' || method === 'members.list') return []
    throw Error(method)
  })
  await act(async () => root.render(<AssistantCapabilityEditor agent={agent} environment={environment} theme="day"/>))
}

it('keeps Rules between MCP and Hooks and saves the explicit rule choice against the current revision', async () => {
  await render([rule])
  expect(Array.from(host.querySelectorAll('.ln-cap-block h3')).map(el => el.textContent))
    .toEqual(['技能', '工具（MCP）', '规则（Rules）', 'Hooks'])
  const group = host.querySelector('[aria-label="规则（Rules）"]')!
  await click(group.querySelector<HTMLElement>('[role="switch"]')!)
  await click(button('保存能力'))
  expect(request).toHaveBeenCalledWith('members.capabilityCatalog.set', {
    agentId: 'a', expectedRevision: 'current', acknowledgeHighRisk: false, reviewedHooks: [],
    selections: [{ kind: 'rule', id: 'r', selected: true }]
  })
})

it('shows the rule-specific empty state and opens the rule picker with a creation action', async () => {
  await render([])
  const group = host.querySelector('[aria-label="规则（Rules）"]')!
  expect(group.textContent).toContain('还没有规则')
  await click(button('添加', group))
  expect(host.textContent).toContain('添加规则')
  expect(button('新建规则')).toBeDefined()
})

it('blocks conflicting tool claims before writing selections', async () => {
  await render([rule, { ...rule, id: 'other', name: 'Other', selected: true }])
  await click(host.querySelector<HTMLElement>('[aria-label="启用 Evidence"]')!)
  await click(button('保存能力'))
  expect(host.textContent).toContain('有两个工具同名')
  expect(request).not.toHaveBeenCalledWith('members.capabilityCatalog.set', expect.anything())
})
