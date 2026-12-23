import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  WorkspaceProjectPane,
  workspaceTreeModelFromHostFailure,
  workspaceTreeModelFromHostPage,
  workspaceTreeVisible
} from './WorkspaceProjectTree'

const source = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')

describe('Desktop project tree maps the Host listing answer', () => {
  it('keeps the real entries, owner and heartbeat the Host listed', () => {
    expect(workspaceTreeModelFromHostPage({
      ownerName: 'desk-b',
      lastHeartbeat: '2026-11-02T00:00:00Z',
      online: true,
      entries: [{ name: 'src', kind: 'dir' }, { name: 'hello.txt', kind: 'file' }],
      truncated: true
    }, '')).toEqual({
      ownerName: 'desk-b',
      online: true,
      lastHeartbeat: '2026-11-02T00:00:00Z',
      status: 'ready',
      relative: '',
      entries: [{ name: 'src', kind: 'dir' }, { name: 'hello.txt', kind: 'file' }],
      truncated: true
    })
  })

  it('treats an empty workspace as loaded, not as a failure', () => {
    expect(workspaceTreeModelFromHostPage({ entries: [] }, 'docs')).toMatchObject({
      status: 'empty', relative: 'docs', entries: [], online: true
    })
    expect(workspaceTreeModelFromHostPage(null, 'docs')).toMatchObject({ status: 'empty', entries: [], ownerName: '' })
  })

  it('maps a missing workspace to no tree at all, exactly like the Web entry', () => {
    expect(workspaceTreeModelFromHostFailure('workspace_not_found', '')).toBeNull()
  })

  it('states an offline node explicitly instead of showing an empty project', () => {
    const model = workspaceTreeModelFromHostFailure('node_offline', 'src')
    expect(model).toMatchObject({ status: 'offline', online: false, relative: 'src', entries: [] })
    expect(model?.message).toBeTruthy()
  })

  it('states a disabled Host channel as an error, differently from offline', () => {
    const unavailable = workspaceTreeModelFromHostFailure('nodes_unavailable', '')
    expect(unavailable).toMatchObject({ status: 'error', online: false, entries: [] })
    expect(unavailable?.message).toBeTruthy()
    expect(unavailable?.message).not.toBe(workspaceTreeModelFromHostFailure('node_offline', '')?.message)
    expect(workspaceTreeModelFromHostFailure('workspace_invalid_request', '')).toMatchObject({ status: 'error' })
  })
})

describe('Desktop keeps the existing tabbed file preview reachable', () => {
  it('never mounts an empty or failed tree over the tabs when tabs are preserved', () => {
    // Desktop: no loader answer yet, no workspace, Host disabled, empty directory.
    expect(workspaceTreeVisible(true, false, false, 0)).toBe(false)
    expect(workspaceTreeVisible(true, true, false, 0)).toBe(false)
    expect(workspaceTreeVisible(true, true, true, 0)).toBe(false)
    // A real listing is the only case that may take a column.
    expect(workspaceTreeVisible(true, true, false, 3)).toBe(true)
  })

  it('keeps the Web behaviour unchanged: the tree may mount with zero entries', () => {
    expect(workspaceTreeVisible(false, true, false, 0)).toBe(true)
    expect(workspaceTreeVisible(false, true, false, 2)).toBe(true)
    expect(workspaceTreeVisible(false, true, true, 2)).toBe(false)
  })

  it('opens files through the existing file-preview tabs, not a second reader', () => {
    const entry = source('./main.tsx')
    // No Desktop inline reader registration: onOpen(path) is the only open path.
    expect(entry).not.toContain('registerWorkspaceFileReader(')
    expect(entry).not.toContain('window.loom.filePreview')
    const tree = source('./WorkspaceProjectTree.tsx')
    expect(tree).toContain('if (!reader) { onOpen(path); return }')
    expect(source('./FilePreviewContext.tsx')).toContain("onOpen={path => { void session.actions.open({ kind: 'camp_workspace'")
  })
})

describe('Desktop project tree wiring stays on one fixed read-only channel', () => {
  it('registers the loader as Desktop grid-preserving and reads the fixed IPC answer', () => {
    const entry = source('./main.tsx')
    expect(entry).toContain("} from './WorkspaceProjectTree'")
    expect(entry).toContain('registerWorkspaceTreeLoader(async (threadId, relative) => {')
    expect(entry).toContain('await window.loom.workspaceFiles({ threadId, relative })')
    expect(entry).toContain('}, { preserveTabbedPreview: true })')
  })

  it('keeps the desktop slot separate from the directly mounted Web tree', () => {
    const tree = source('./WorkspaceProjectTree.tsx')
    expect(tree).toContain('className="workspace-project-slot"')
    expect(tree).toContain('{pane}</div>')
    expect(tree).toContain('if (!loaderPreservesTabbedPreview) return pane')
  })

  it('still reaches the tree through the existing preview pane mount', () => {
    expect(source('./FilePreviewContext.tsx')).toContain('<LiveWorkspaceProjectTree threadId={session.threadId}')
  })
})

it('keeps the complete nested filename available when its visible row is ellipsized', () => {
  const name = '长文件名'.repeat(20) + '.txt'
  const markup = renderToStaticMarkup(createElement(WorkspaceProjectPane, {
    ownerName: 'desk', online: true, everLoaded: true, selected: 'src/' + name,
    entries: [{ kind: 'dir', name: 'src', children: [{ kind: 'file', name }] }]
  }))
  expect(markup).toContain('aria-expanded="true"')
  expect(markup).toContain('aria-current="true"')
  expect(markup).toContain(`title="${name}">${name}</span>`)
})
