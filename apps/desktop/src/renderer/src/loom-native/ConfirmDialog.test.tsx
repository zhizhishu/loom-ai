// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfirmDialog, SurfaceDialog, UnsavedNotice } from './Controls'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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

const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]')
const buttons = () => Array.from(dialog()!.querySelectorAll('button'))
async function escape() {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
}

describe('ConfirmDialog', () => {
  it('renders a themed confirmation above the page and dispatches the two choices separately', async () => {
    const props = { title: '隐藏对话？', description: '消息会保留。', onCancel: vi.fn(), onConfirm: vi.fn() }
    await act(async () => { root.render(<ConfirmDialog {...props} open={false}/>) })
    expect(dialog()).toBeNull()
    await act(async () => { root.render(<ConfirmDialog {...props} open theme="night"/>) })
    const panel = dialog()!
    expect(host.contains(panel)).toBe(false)
    expect(panel.closest('.ln-portal')?.getAttribute('data-theme')).toBe('night')
    expect(document.getElementById(panel.getAttribute('aria-labelledby')!)?.textContent).toBe(props.title)
    expect(document.getElementById(panel.getAttribute('aria-describedby')!)?.textContent).toBe(props.description)
    const [cancel, accept] = buttons()
    expect([cancel.textContent, accept.textContent]).toEqual(['取消', '确认'])
    await act(async () => { cancel.click() })
    expect(props.onCancel).toHaveBeenCalledTimes(1)
    expect(props.onConfirm).not.toHaveBeenCalled()
    await act(async () => { accept.click() })
    expect(props.onConfirm).toHaveBeenCalledTimes(1)
  })

  it('blocks both actions and Escape while a destructive action is pending', async () => {
    const onCancel = vi.fn(), onConfirm = vi.fn()
    await act(async () => {
      root.render(<ConfirmDialog open title="删除对话？" danger busy confirmLabel="删除中…" onCancel={onCancel} onConfirm={onConfirm}/>)
    })
    expect(dialog()!.getAttribute('aria-busy')).toBe('true')
    expect(dialog()!.hasAttribute('aria-describedby')).toBe(false)
    expect(buttons().every(button => button.disabled)).toBe(true)
    expect(buttons()[1].textContent).toBe('删除中…')
    await escape()
    expect(onConfirm).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('keeps a nested editor open on Escape and only discards on explicit confirmation', async () => {
    const close = vi.fn(), keep = vi.fn(), discard = vi.fn()
    await act(async () => {
      root.render(<SurfaceDialog open title="编辑" onClose={close}>
        <UnsavedNotice onKeep={keep} onDiscard={discard}/>
      </SurfaceDialog>)
    })
    expect(dialog()!.querySelector('h2')?.textContent).toBe('改动还没保存')
    expect(document.querySelectorAll('[role="alertdialog"] button')).toHaveLength(2)
    const [cancel, accept] = buttons()
    expect(cancel.textContent).toBe('继续编辑')
    expect(cancel.classList.contains('is-primary')).toBe(true)
    expect(accept.textContent).toBe('放弃修改并关闭')
    expect(accept.classList.contains('is-danger')).toBe(true)
    await escape()
    expect(close).not.toHaveBeenCalled()
    expect(keep).toHaveBeenCalledTimes(1)
    expect(discard).not.toHaveBeenCalled()
    await act(async () => { accept.click() })
    expect(discard).toHaveBeenCalledTimes(1)
  })
})
