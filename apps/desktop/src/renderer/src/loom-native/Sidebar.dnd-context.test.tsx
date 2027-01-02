// @vitest-environment happy-dom
import { act, createRef, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContextActionMenu } from './ContextActionMenu'
import { Sidebar } from './Sidebar'
import type { AgentProfile, ConversationItem } from './types'

vi.mock('../MemberAvatar', () => ({ MemberAvatar: () => null }))

const room: ConversationItem = {
  id: 'r1', threadId: 'r1', agentId: 'a1', missionId: null, title: '六月计划', subtitle: '', unread: false, updatedAt: null
}
const assistant = { ...room, id: 'agent:a1', threadId: null, title: 'A' }
const base = { agents: [], items: [room, assistant], selectedId: null, loading: false, onSelect: vi.fn(), onCollapse: vi.fn(), onCreate: vi.fn() }
const hitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint')
let host: HTMLDivElement
let root: Root

async function mount(view: ReactElement, sheet = false) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: sheet } as MediaQueryList)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => { root.render(view) })
}

afterEach(async () => {
  await act(async () => { root.unmount() })
  host.remove()
  if (hitTest) Object.defineProperty(document, 'elementFromPoint', hitTest)
  else Reflect.deleteProperty(document, 'elementFromPoint')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))

describe('会话列表排序和操作菜单', () => {
  it('labels mixed runs without wrapping or moving rows, and exposes one assistant shortcut', async () => {
    const navigation = {
      attentionCount: 0, apps: [], searchRef: createRef<HTMLButtonElement>(), settingsRef: createRef<HTMLButtonElement>(),
      appsRef: createRef<HTMLButtonElement>(), onSearch: vi.fn(), onSettings: vi.fn(), onWork: vi.fn(), onLibrary: vi.fn(),
      onCreateAssistant: vi.fn(), onQuickAsk: vi.fn(), quickAskUnavailable: false,
      profile: { shortcutKey: 'Ctrl', onSettings: vi.fn() }, updateBadge: null
    }
    const items = [room, assistant, { ...room, id: 'r2', threadId: 'r2' }, { ...assistant, id: 'agent:a2', agentId: 'a2' }]
    await mount(<Sidebar {...base} items={items} navigation={navigation} onReorder={vi.fn()}/>)
    const rows = host.querySelectorAll<HTMLElement>('.ln-conversations > .ln-conversation-row')
    expect(Array.from(rows, row => row.dataset.sortableId)).toEqual(items.map(item => item.id))
    expect(host.querySelectorAll('.ln-sidebar-section-head button')).toHaveLength(1)
    expect(host.querySelector('.ln-sidebar-work')?.textContent).toBe('')
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="sidebar-new-chat-pill"]')!.click()
      host.querySelector<HTMLButtonElement>('[data-testid="sidebar-library-pill"]')!.click()
      host.querySelector<HTMLButtonElement>('.ln-sidebar-section-head button')!.click()
    })
    expect(base.onCreate).toHaveBeenCalledOnce()
    expect(navigation.onLibrary).toHaveBeenCalledOnce()
    expect(navigation.onCreateAssistant).toHaveBeenCalledOnce()
    expect(base.onSelect).not.toHaveBeenCalled()
  })

  it('保留传入的手动顺序，拖拽只回传可见的普通行', async () => {
    const onReorder = vi.fn()
    const newer = { ...room, id: 'r2', threadId: 'r2', updatedAt: '2026-12-10T10:00:00Z' }
    const primary = { agentId: 'a1', displayName: 'A', teamRole: '', presence: 'present', removedAt: null, isBuiltinPiPrimary: true } as AgentProfile
    await mount(<Sidebar {...base} agents={[primary]} items={[room, assistant, newer]} onReorder={onReorder}/>)
    const rows = Array.from(host.querySelectorAll<HTMLElement>('[data-sortable-id]'))
    expect(rows.map(row => row.dataset.sortableId)).toEqual(['r1', 'r2'])
    expect(host.querySelector('.ln-conversations > .ln-primary-hero')).not.toBeNull()
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => rows[1] })
    const pointer = (type: string, clientY: number) => new PointerEvent(type, { bubbles: true, button: 0, pointerId: 1, pointerType: 'mouse', clientY })
    await act(async () => {
      rows[0].dispatchEvent(pointer('pointerdown', 1))
      rows[0].dispatchEvent(pointer('pointermove', 60))
    })
    expect(rows[1].dataset.dragOver).toBe('after')
    await act(async () => { rows[0].dispatchEvent(pointer('pointerup', 60)) })
    expect(onReorder).toHaveBeenCalledWith(['r2', 'r1'])
    expect(base.onSelect).not.toHaveBeenCalled()
  })

  it('右键作用于点中的群，不切换会话；删除项走确认回调', async () => {
    const onDeleteConversation = vi.fn()
    await mount(<Sidebar {...base} theme="night" selectedId={assistant.id} onEditAssistant={vi.fn()} onManageMembers={vi.fn()}
      onRenameConversation={vi.fn()} onHideConversation={vi.fn()} onDeleteConversation={onDeleteConversation}/>)
    expect(host.querySelector('.ln-conversation-edit')).toBeNull()
    await act(async () => {
      host.querySelector('[data-sortable-id="r1"]')!.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: window.innerWidth, clientY: window.innerHeight
      }))
    })
    const menu = document.querySelector<HTMLElement>('.ln-portal[data-theme="night"] .ln-context-action-menu')!
    expect(host.contains(menu)).toBe(false)
    expect(parseFloat(menu.style.left)).toBeLessThan(window.innerWidth)
    expect(parseFloat(menu.style.top)).toBeLessThan(window.innerHeight)
    expect(buttons().map(node => node.textContent)).toEqual(['打开助手设置', '管理群成员', '重命名对话', '隐藏对话', '删除对话'])
    const remove = buttons()[4]
    expect(remove.classList.contains('is-danger')).toBe(true)
    await act(async () => { remove.click() })
    expect(onDeleteConversation).toHaveBeenCalledWith(room)
    expect(base.onSelect).not.toHaveBeenCalled()
    expect(buttons()).toHaveLength(0)
  })

  it('窄屏更多按钮打开底部面板，助手入口不暴露群聊动作', async () => {
    const edit = vi.fn()
    await mount(<Sidebar {...base} onEditAssistant={edit} onDeleteConversation={vi.fn()}/>, true)
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-sortable-id="agent:a1"] .ln-conversation-more')!.click() })
    expect(document.querySelector('.ln-context-action-menu.is-sheet .ln-context-cancel')?.textContent).toBe('取消')
    expect(buttons()).toHaveLength(1)
    await act(async () => { buttons()[0].click() })
    expect(edit).toHaveBeenCalledWith('a1')
    expect(base.onSelect).not.toHaveBeenCalled()
  })

  it('方向键跳过禁用项并循环，外部滚动关闭菜单', async () => {
    const close = vi.fn()
    await mount(<ContextActionMenu open anchor={{ x: 1, y: 2 }} onClose={close}
      items={['a', 'b', 'c'].map(id => ({ id, label: id, disabled: id === 'b', onSelect: vi.fn() }))}/>)
    const [a, , c] = buttons()
    a.focus()
    const down = () => new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })
    a.dispatchEvent(down())
    expect(document.activeElement).toBe(c)
    c.dispatchEvent(down())
    expect(document.activeElement).toBe(a)
    window.dispatchEvent(new Event('scroll'))
    expect(close).toHaveBeenCalledTimes(1)
  })
})
