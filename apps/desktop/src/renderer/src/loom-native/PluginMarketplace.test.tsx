// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ThreadClient } from '../camp-client'
import { PluginMarketplace } from './PluginMarketplace'

// Exercise the actual disclosure form without depending on portal animation timing.
vi.mock('./Controls', async original => ({
  ...await original<typeof import('./Controls')>(),
  SurfaceDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null
}))

const skill = {
  id: 'skill:review', kind: 'skill', name: 'Review', slug: 'review', summary: 'Review a change',
  sourceLabel: 'LOOM', defaultLocation: 'host', riskLevel: 'low', installed: false,
  disclosure: { writesMarkdownOnly: true, runsLocalCommand: false, touchesExternalCliConfig: false, summary: 'Review' }
}
const mcp = {
  ...skill, id: 'mcp:demo', kind: 'mcp', name: 'Demo', slug: 'demo', riskLevel: 'high',
  defaultLocation: 'node', transport: 'stdio', defaultEndpoint: 'example', defaultArgs: ['one'],
  disclosure: { ...skill.disclosure, writesMarkdownOnly: false, runsLocalCommand: true }
}
const request = vi.fn()
const onChanged = vi.fn()
let root: Root
let host: HTMLElement
const byId = (id: string) => host.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!
const open = async (kind: string) => act(async () => {
  host.querySelector<HTMLButtonElement>('[data-kind="' + kind + '"] button')!.click()
})

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  onChanged.mockClear()
  request.mockReset().mockResolvedValueOnce({ source: 'curated', items: [skill, mcp] })
  const client = { request } as unknown as ThreadClient
  await act(async () => root.render(<PluginMarketplace client={client} theme="day" onChanged={onChanged}/>))
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it('discloses permissions before installing and only marks a confirmed Skill as installed', async () => {
  expect(host.querySelectorAll('[data-testid="marketplace-risk"]')).toHaveLength(1)
  await open('skill')
  expect(byId('marketplace-disclosure').textContent).toContain('只保存 Markdown 文件。')
  expect(request).toHaveBeenCalledTimes(1)
  request.mockResolvedValueOnce({ status: 'installed' })
  await act(async () => byId('marketplace-confirm').click())
  expect(request).toHaveBeenLastCalledWith('marketplace.skill.install', { itemId: skill.id })
  expect(host.querySelector('[data-kind="skill"]')?.getAttribute('data-installed')).toBe('true')
  expect(onChanged).toHaveBeenCalledOnce()
})

it('shows the command and location, and does not report a config conflict as an installation', async () => {
  request.mockResolvedValueOnce({ servers: [], configDigest: 'first', permissionIssue: false })
  await open('mcp')
  expect(request).toHaveBeenLastCalledWith('mcp.config.get')
  expect(byId('marketplace-disclosure').textContent).toContain('使用时会运行系统命令。')
  expect(byId('marketplace-execution-location').textContent).toContain('本机与设备')
  request.mockResolvedValueOnce({ status: 'conflict', actualConfigDigest: 'second' })
  await act(async () => byId('marketplace-confirm').click())
  expect(request).toHaveBeenLastCalledWith('marketplace.mcp.install', {
    itemId: mcp.id, name: 'demo', executionLocation: 'node', expectedConfigDigest: 'first', args: ['one']
  })
  expect(byId('marketplace-confirm').disabled).toBe(true)
  expect(host.querySelector('[role="alert"]')).not.toBeNull()
  expect(onChanged).not.toHaveBeenCalled()
})
