import './loom-native/layers.css'
import './runtime-error-log'
import { StrictMode, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { PageZoomFeedback } from './PageZoomFeedback'
import { WindowsApplicationMenu } from './WindowsApplicationMenu'
import { applyRendererPlatform } from './renderer-platform'
import {
  registerWorkspaceTreeLoader,
  workspaceTreeModelFromHostFailure, workspaceTreeModelFromHostPage
} from './WorkspaceProjectTree'
import './styles.css'
import './member-editor.css'

applyRendererPlatform(document.documentElement, window.loom.platform)

// T7 项目树：Desktop 走 Main 那条固定的只读列举通道，并保留既有文件预览：
// 宿主没开/失败/空/无工作区都不挂载树；打开文件仍走既有预览标签页（onOpen）。
registerWorkspaceTreeLoader(async (threadId, relative) => {
  const result = await window.loom.workspaceFiles({ threadId, relative })
  return result.ok ? workspaceTreeModelFromHostPage(result.value, relative) : workspaceTreeModelFromHostFailure(result.code, relative)
}, { preserveTabbedPreview: true })

/** The native menu is keyboard-accessible without reserving a title-bar row. */
function WindowsMenuShortcut() {
  const host = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const menu = host.current
    if (!menu) return
    let altPressed = false
    let opener: HTMLElement | null = null
    const close = (restore: boolean) => {
      altPressed = false
      if (menu.hidden) return
      menu.hidden = true
      if (restore && opener?.isConnected) opener.focus({ preventScroll: true })
      opener = null
    }
    const show = (accessKey?: string) => {
      if (document.querySelector('[role="dialog"]:not([data-state="closed"]),[role="alertdialog"],[role="menu"]')) return
      if (menu.hidden) opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
      menu.hidden = false
      const button = menu.querySelector<HTMLButtonElement>(accessKey ? `button[accesskey="${accessKey}"]` : '[role="menuitem"][tabindex="0"]')
      button?.focus({ preventScroll: true })
      if (accessKey) button?.click()
    }
    const keydown = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing) return
      altPressed = event.key === 'Alt' && !event.ctrlKey && !event.shiftKey
      if (event.ctrlKey || event.metaKey || event.shiftKey) return
      if (event.key === 'Escape' && !menu.hidden) { event.preventDefault(); close(true) }
      else if (event.key === 'F10') { event.preventDefault(); if (menu.hidden) show(); else close(true) }
      else if (event.altKey && /^[fevw]$/i.test(event.key)) { event.preventDefault(); show(event.key.toLowerCase()) }
    }
    const keyup = (event: KeyboardEvent) => {
      if (event.key !== 'Alt' || !altPressed) return
      altPressed = false
      event.preventDefault()
      if (menu.hidden) show(); else close(true)
    }
    const outside = (event: Event) => { if (event.target instanceof Node && !menu.contains(event.target)) close(false) }
    const blur = () => close(false)
    window.addEventListener('keydown', keydown)
    window.addEventListener('keyup', keyup)
    window.addEventListener('blur', blur)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    return () => {
      window.removeEventListener('keydown', keydown)
      window.removeEventListener('keyup', keyup)
      window.removeEventListener('blur', blur)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
    }
  }, [])
  return <div ref={host} className="windows-menu-popup" hidden><WindowsApplicationMenu /></div>
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {window.loom.platform === 'win32' && <WindowsMenuShortcut />}
    <App />
    <PageZoomFeedback />
  </StrictMode>
)
