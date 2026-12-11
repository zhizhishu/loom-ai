import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { LocalHookReviewScope } from '../member-catalog-model'
import { HookScopeSummary } from './HookScopeSummary'

const piScope = (fileAccess: unknown): LocalHookReviewScope => ({
  scopeKind: 'local', memberId: 'agent_1', campId: 'camp_1', executionHostId: 'host_1',
  workspaceRoot: 'C:/work', workspaceAuthority: { kind: 'camp', campId: 'camp_1' },
  adapterKind: 'pi', permissionsDigest: 'sha256:permissions',
  permissions: { adapterKind: 'pi', schemaVersion: 1, values: { loom_file_access: fileAccess } }
})

describe('Hook scope summary', () => {
  it('shows Pi file access instead of the DSH sandbox and approval pair', () => {
    const html = renderToStaticMarkup(createElement(HookScopeSummary, { scope: piScope('workspace_read_write') }))
    expect(html).toContain('文件权限：读写工作目录')
    expect(html).not.toContain('操作确认')
    expect(html).not.toContain('未提供')
    expect(html).toContain('host_1')
    expect(html).toContain('C:/work')
  })

  it('reads the mode out of an object-shaped Pi file policy', () => {
    const html = renderToStaticMarkup(createElement(HookScopeSummary, { scope: piScope({ mode: 'workspace_read_only' }) }))
    expect(html).toContain('文件权限：只读工作目录')
    expect(html).not.toContain('未提供')
  })
})
