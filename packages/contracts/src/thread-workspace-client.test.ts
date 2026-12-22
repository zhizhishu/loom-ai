import { describe, expect, it, vi } from 'vitest'
import { withThreadWorkspaceMethods, type ThreadClient } from '../../../apps/desktop/src/renderer/src/camp-client'

describe('authenticated thread workspace transport', () => {
  it('uses the injected transport, preserving paths, decisions, and original-download mode', async () => {
    const request = vi.fn().mockResolvedValue([])
    const original = { request } as unknown as ThreadClient
    const client = withThreadWorkspaceMethods(original)
    const threadId = 'room'
    await client.listThreadWorkspaceFiles!({ threadId })
    await client.previewThreadWorkspaceFile!({ threadId, relativePath: 'reports/预算.xlsx' })
    await client.previewThreadWorkspaceFile!({ threadId, relativePath: 'reports/预算.xlsx', download: true })
    await client.resolveApprovalsBatch!({ threadId, decisions: [{ approvalId:'review',optionId:'core.deny',expectedVersion:2 }] })
    expect(request.mock.calls).toEqual([
      ['thread.workspace.files',{threadId}],
      ['thread.workspace.file.preview',{threadId,relativePath:'reports/预算.xlsx'}],
      ['thread.workspace.file.preview',{threadId,relativePath:'reports/预算.xlsx',download:true}],
      ['action.approval.resolve_batch',{threadId,decisions:[{approvalId:'review',optionId:'core.deny',expectedVersion:2}]}]
    ])
    expect(withThreadWorkspaceMethods(original)).toBe(client)
  })
  it('keeps independent sessions separate and never redispatches a failed decision', async () => {
    const a = vi.fn().mockRejectedValue(new Error('session expired'))
    const b = vi.fn().mockResolvedValue([])
    const first = withThreadWorkspaceMethods({request:a} as unknown as ThreadClient)
    const second = withThreadWorkspaceMethods({request:b} as unknown as ThreadClient)
    await expect(first.resolveApprovalsBatch!({threadId:'first',decisions:[{approvalId:'review',optionId:'core.deny'}]})).rejects.toThrow('session expired')
    expect(a).toHaveBeenCalledTimes(1); expect(b).not.toHaveBeenCalled()
    await second.listThreadWorkspaceFiles!({threadId:'second'})
    expect(b).toHaveBeenCalledWith('thread.workspace.files',{threadId:'second'})
  })
})
