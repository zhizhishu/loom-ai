// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BusinessEnvironment } from '../business-environment'
import type { AgentProfile, ThreadSnapshot } from './types'
import { RoomMembersDialog } from './RoomDialog'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock('./Avatar', () => ({ Avatar: () => null, LoomMark: () => null }))

let host: HTMLDivElement
let root: Root
beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
})

async function renderRoom(ids = ['a', 'b'], cloudPeople?: unknown, agents: AgentProfile[] = []) {
  const snapshot = {
    thread: { id: 't', title: '茶话会', version: 8, defaultLeadAgentId: 'a', membershipGeneration: 2 },
    members: ids.map(agentId => ({ agentId, displayName: agentId.toUpperCase(), membershipStatus: 'active', profilePresence: 'present' }))
  } as unknown as ThreadSnapshot
  let lead = 'a'
  const request = vi.fn(async (method: string, _params?: unknown) => {
    switch (method) {
      case 'threads.members.removalPreview':
        return { threadId: 't', agentId: 'a', isDefaultLead: lead === 'a', removable: true, remainingMemberCount: 1,
          membershipGeneration: 2, membershipVersion: 3 }
      case 'threads.changeDefaultLead':
        lead = 'b'
        return { status: 'applied', payload: { defaultLeadAgentId: lead } }
      case 'threads.members.remove':
        return { status: 'applied', payload: { membershipGeneration: 3 } }
      case 'threads.setHidden':
        return { status: 'applied', payload: { hidden: true } }
      default: throw new Error(method)
    }
  })
  const environment = { client: { request }, cloudPeople } as unknown as BusinessEnvironment
  const handlers = {
    onEditAssistant: vi.fn(), onQuickCreateAssistant: vi.fn(), onClose: vi.fn(),
    onRefresh: vi.fn(async () => {}), onDeleteRoom: vi.fn(async (_threadId: string, _version: number) => {})
  }
  await act(async () => {
    root.render(<RoomMembersDialog open theme="night" environment={environment} agents={agents} snapshot={snapshot} {...handlers}/>)
  })
  return { request, ...handlers }
}

function button(label: string, container = '.ln-room-dialog') {
  const result = Array.from(document.querySelectorAll<HTMLButtonElement>(container + ' button')).find(b => b.textContent === label)
  expect(result).toBeDefined()
  return result!
}

const click = async (el: HTMLElement) => { await act(async () => { el.click() }) }

describe('RoomMembersDialog', () => {
  it('displays legacy DSH pairs by model name without changing the saved route', async () => {
    const model = { mode: 'explicit', modelId: '["provider","org/flash"]', options: {} }
    const agents = [
      { agentId: 'a', runtimeConfiguration: { adapterKind: 'deepseek-harness', model } },
      { agentId: 'b', runtimeConfiguration: { adapterKind: 'pi', model: { mode: 'runtime_default' } } }
    ] as unknown as AgentProfile[]
    await renderRoom(['a', 'b'], undefined, agents)
    const labels = document.querySelectorAll('.ln-member-runtime-line small')
    expect(Array.from(labels, label => label.textContent)).toEqual(['flash', '引擎默认'])
    expect(labels[0].getAttribute('title')).toBe('flash')
    expect(model.modelId).toBe('["provider","org/flash"]')
  })

  it('names the successor before issuing either command and hands over on one confirmation', async () => {
    const { request, onRefresh } = await renderRoom()
    await click(button('移出'))
    const prompt = document.querySelector('[role="alertdialog"]')!
    expect(prompt.textContent).toContain('将「A」移出群聊？移出后将由「B」自动接任协调助手。')
    expect(prompt.closest('.ln-portal')?.getAttribute('data-theme')).toBe('night')
    expect(request).not.toHaveBeenCalled()
    await click(button('确认移出', '[role="alertdialog"]'))
    expect(request).toHaveBeenCalledWith('threads.changeDefaultLead', expect.objectContaining({
      command: { threadId: 't', expectedVersion: 8, successorAgentId: 'b' }
    }))
    expect(request).toHaveBeenLastCalledWith('threads.members.remove', expect.anything())
    expect(onRefresh).toHaveBeenCalledTimes(1)
  })

  it('protects the last assistant and offers quick creation without a large placeholder', async () => {
    const { onQuickCreateAssistant, request } = await renderRoom(['a'])
    expect(button('移出').disabled).toBe(true)
    expect(button('移出').title).toContain('群里至少留 1 位助手')
    expect(document.querySelector('.ln-members-empty')).toBeNull()
    await click(button('新建助手'))
    expect(onQuickCreateAssistant).toHaveBeenCalledTimes(1)
    expect(request).not.toHaveBeenCalled()
  })

  it('opens settings on right click and offers the lead action through the same menu', async () => {
    const { onEditAssistant } = await renderRoom()
    const row = document.querySelectorAll('.ln-member-row')[1]
    await act(async () => { row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })) })
    await click(button('打开助手设置', '[role="menu"]'))
    expect(onEditAssistant).toHaveBeenCalledWith('b')
    await click(row.querySelector<HTMLButtonElement>('.ln-room-more')!)
    expect(button('设为协调助手', '[role="menu"]').disabled).toBe(false)
  })

  it('keeps dismissal, hiding and permanent deletion separate', async () => {
    const { onDeleteRoom, request, onClose } = await renderRoom()
    await click(button('隐藏对话'))
    await click(button('取消', '[role="alertdialog"]'))
    expect(request).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    await click(button('删除对话'))
    expect(onDeleteRoom).not.toHaveBeenCalled()
    await click(button('删除对话', '[role="alertdialog"]'))
    expect(onDeleteRoom).toHaveBeenCalledExactlyOnceWith('t', 8)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('only offers removal for a non-owner, with an account-preserving confirmation', async () => {
    const owner = { id: 'o', role: 'owner', displayName: '房主' }
    const removeCampMember = vi.fn(async (_threadId: string, _userId: string) => ['o'])
    await renderRoom(['a'], {
      current: owner, users: async () => [owner, { id: 'u', role: 'member', displayName: '来宾' }],
      campMembers: async () => ['o', 'u'], removeCampMember
    })
    const menus = document.querySelectorAll<HTMLButtonElement>('[data-cloud-people] .ln-room-more')
    expect(menus).toHaveLength(1)
    await click(menus[0])
    await click(button('移出群聊', '[role="menu"]'))
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('账号会保留')
    expect(removeCampMember).not.toHaveBeenCalled()
    await click(button('确认移出', '[role="alertdialog"]'))
    expect(removeCampMember).toHaveBeenCalledExactlyOnceWith('t', 'u')
  })
})
