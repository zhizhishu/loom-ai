// @vitest-environment happy-dom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import { LoomApp } from './LoomApp'
import type { AgentProfile, ConversationItem, WorkBundle } from './types'
import { WorkspaceSearch } from './WorkspaceSearch'
import { searchWorkspace } from './workspace-search'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Avatar image loading and Host projections are not part of keyboard navigation.
vi.mock('./Avatar', () => ({ Avatar: () => null, LoomMark: () => null }))
vi.mock('./useLoomData', () => ({ useLoomData: () => shellData }))
// Exercise the real SettingsPage guard and confirmation, without a live connection editor.
vi.mock('./SettingsMachine', () => ({
  ConnectionsSection: ({ onDirtyChange }: { onDirtyChange(dirty: boolean): void }) =>
    <input aria-label="Draft" onChange={event => onDirtyChange(Boolean(event.target.value))}/>,
  RuntimeSection: () => null
}))

const thread: ConversationItem = {
  id: 'shared', threadId: 'thread', title: 'Work with MCP', subtitle: '', agentId: null, missionId: null, updatedAt: null, unread: false
}
const agent = { agentId: 'shared', displayName: 'Work assistant', removedAt: null } as AgentProfile
const bundle = {
  mission: { missionId: 'mission', title: 'Work mission', threadId: 'thread', runningAgentIds: [] },
  tasks: [{ taskId: 'shared', title: 'Work task', description: 'Unlisted thread', status: 'draft', assigneeAgentId: null }], candidates: [],
  artifacts: [{ artifactId: 'shared', relativePath: 'reports/work.md' }]
} as unknown as WorkBundle
const shellData = {
  agents: [], conversations: [], bundles: [bundle], missions: [], snapshot: null, selectedId: null,
  openConversation: vi.fn(async () => {})
}

let host: HTMLDivElement, root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
})

const combobox = () => document.querySelector<HTMLInputElement>('input[role="combobox"]')!
const options = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="listbox"] [role="option"]'))
const selected = () => options().filter(row => row.getAttribute('aria-selected') === 'true')

async function type(input: HTMLInputElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function press(key: string, flags: { isComposing?: boolean; keyCode?: number } = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
  for (const [name, value] of Object.entries(flags)) Object.defineProperty(event, name, { value })
  await act(async () => { combobox().dispatchEvent(event) })
  return event
}
async function mountSearch(initialQuery: string) {
  const handlers = {
    onClose: vi.fn(), onDestination: vi.fn(), onConversation: vi.fn(), onAssistant: vi.fn(), onWork: vi.fn(), onArtifact: vi.fn()
  }
  function Harness() {
    const [query, onQuery] = useState(initialQuery)
    return <WorkspaceSearch query={query} onQuery={onQuery} results={searchWorkspace(query, [thread], [agent], [bundle])} {...handlers}/>
  }
  await act(async () => { root.render(<Harness/>) })
  return handlers
}

describe('workspace search', () => {
  it('clears a nonempty search without leaving the input or closing the dialog', async () => {
    const handlers = await mountSearch('work')
    const clear = () => host.querySelector<HTMLButtonElement>('.ln-spotlight-search button')
    await act(async () => { clear()!.click() })
    expect(combobox().value).toBe('')
    expect(document.activeElement).toBe(combobox())
    expect(clear()).toBeNull()
    expect(handlers.onClose).not.toHaveBeenCalled()
  })
  it('uses one visible and accessible selection across all six groups without moving input focus', async () => {
    const handlers = await mountSearch('work')
    const input = combobox()
    const list = document.getElementById(input.getAttribute('aria-controls')!)!
    const rows = options()
    expect(list.getAttribute('role')).toBe('listbox')
    expect(list.querySelectorAll('[role="group"]')).toHaveLength(6)
    expect(rows.map(row => row.querySelector('strong')?.textContent)).toEqual([
      '工作空间', '工作目录', thread.title, agent.displayName, 'Work task', 'work.md'
    ])
    expect(new Set(rows.map(row => row.id)).size).toBe(rows.length)
    expect(host.querySelector('[role="status"]')?.textContent).toContain('6')
    await press('ArrowUp')
    for (const [index, row] of rows.entries()) {
      if (index > 0) await press('ArrowDown')
      expect(selected()).toEqual([row])
      expect(input.getAttribute('aria-activedescendant')).toBe(row.id)
      expect(document.activeElement).toBe(input)
      await press('Enter')
    }
    expect(handlers.onDestination.mock.calls.map(([hit]) => [hit.kind, hit.id])).toEqual([['page', 'work'], ['settings', 'workspace']])
    expect(handlers.onConversation).toHaveBeenCalledWith(thread)
    expect(handlers.onAssistant).toHaveBeenCalledWith(agent.agentId)
    expect(handlers.onWork).toHaveBeenCalledWith(expect.objectContaining({ task: bundle.tasks[0] }))
    expect(handlers.onArtifact).toHaveBeenCalledWith(expect.objectContaining({ artifact: bundle.artifacts[0], bundle }))
    await press('ArrowDown')
    expect(selected()).toEqual([rows[5]])
    await press('ArrowUp')
    expect(selected()).toEqual([rows[4]])
    expect(handlers.onClose).toHaveBeenCalledTimes(6)
  })

  it('resets on typing, gives destination hits priority, and leaves IME confirmation to the input', async () => {
    const handlers = await mountSearch('work')
    await press('ArrowDown')
    await press('ArrowDown')
    await type(combobox(), 'mcp')
    expect(selected()[0].querySelector('strong')?.textContent).toBe('插件与扩展')
    expect((await press('Enter', { isComposing: true })).defaultPrevented).toBe(false)
    expect((await press('Enter', { keyCode: 229 })).defaultPrevented).toBe(false)
    expect(handlers.onClose).not.toHaveBeenCalled()
    expect(handlers.onDestination).not.toHaveBeenCalled()
    await press('Enter')
    expect(handlers.onDestination).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'settings', id: 'connections' }))

    await type(combobox(), 'no such result')
    expect(options()).toHaveLength(0)
    expect(combobox().hasAttribute('aria-activedescendant')).toBe(false)
    await press('ArrowDown')
    await press('Enter')
    expect(handlers.onClose).toHaveBeenCalledTimes(1)
    await press('Escape')
    expect(handlers.onClose).toHaveBeenCalledTimes(2)
  })

  it('keeps pointer selection on the same read-only route as Enter', async () => {
    const handlers = await mountSearch('automation')
    const [row] = options()
    const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    row.dispatchEvent(down)
    expect(down.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(combobox())
    await act(async () => { row.click() })
    expect(handlers.onDestination).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'page', id: 'automations' }))
  })

  it('dismisses the palette before asking to leave dirty settings; keep and discard both work', async () => {
    const onSection = vi.fn()
    const client = { request: async (method: string) => method === 'mcp.config.get' ? { servers: [], configDigest: '0' } : [] }
    await import('./SettingsPage')
    await act(async () => {
      root.render(<LoomApp initialSettingsSection="connections" onSettingsSectionChange={onSection}
        environment={{ client } as unknown as BusinessEnvironment}/>)
    })
    for (let i = 0; i < 40 && !host.querySelector('[aria-label="Draft"]'); i++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
    }
    const draft = host.querySelector<HTMLInputElement>('[aria-label="Draft"]')!
    await type(draft, 'not saved')
    const jump = async (query: string, modifier: 'ctrlKey' | 'metaKey') => {
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', [modifier]: true })) })
      expect(document.activeElement).toBe(combobox())
      await type(combobox(), query)
      await press('Enter')
      expect(combobox()).toBeNull()
    }
    const decide = async (label: string) => {
      const button = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(el => el.textContent === label)
      expect(button).toBeDefined()
      await act(async () => { button!.click() })
    }

    expect(host.querySelector('.ln-frame')?.hasAttribute('inert')).toBe(true)
    expect(host.querySelector('.ln-settings-surface')?.contains(draft)).toBe(true)
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true })) })
    expect(draft.value).toBe('not saved')
    expect(draft.isConnected).toBe(true)
    expect(onSection.mock.calls).toEqual([['connections']])
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="settings-close"]')!.click() })
    await decide('继续编辑')
    expect(draft.isConnected).toBe(true)
    expect(draft.value).toBe('not saved')
    await jump('mcp', 'metaKey') // Already here: keep the draft without a discard prompt.
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
    for (const query of ['automation', 'unlisted']) {
      await jump(query, 'ctrlKey')
      expect(onSection.mock.calls).toEqual([['connections']])
      await decide('继续编辑')
      expect(draft.isConnected).toBe(true)
      expect(draft.value).toBe('not saved')
      expect(shellData.openConversation).not.toHaveBeenCalled()
    }

    await jump('model', 'metaKey')
    expect(onSection.mock.calls).toEqual([['connections']])
    await decide('放弃修改并关闭')
    expect(onSection.mock.calls).toEqual([['connections'], ['runtime']])
    expect(draft.isConnected).toBe(false)
  })
})
