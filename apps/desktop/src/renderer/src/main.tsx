import './loom-native/layers.css'
import './runtime-error-log'
import { StrictMode } from 'react'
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

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {window.loom.platform === 'win32' && <WindowsApplicationMenu />}
    <App />
    <PageZoomFeedback />
  </StrictMode>
)
