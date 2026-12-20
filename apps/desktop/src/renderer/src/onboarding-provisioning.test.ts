import { describe, expect, it, vi } from 'vitest'
import type { AdapterInstallation, AdapterPermissionConfig, OnboardingRuntimeSelection, OnboardingSnapshot } from '@contracts'
import { provisionFirstRun } from './onboarding-provisioning'

function inProgress(): Extract<OnboardingSnapshot, { status: 'in_progress' }> {
  return {
    schemaVersion: 4,
    status: 'in_progress',
    step: 'runtime',
    selectedMemberRole: null,
    runtimeSelection: { adapterKind: 'pi', model: { mode: 'explicit', modelId: 'deepseek-v4.1-flash', options: {} } },
    provisioning: null
  }
}

const permissions = { adapterKind: 'pi' as const, schemaVersion: 1, values: {} }
const installation = {
  adapterKind: 'pi',
  installationClass: 'managed_default',
  authScope: 'default',
  memberRuntimeDefaults: {
    adapterKind: 'pi',
    model: { mode: 'explicit', modelId: 'deepseek-v4.1-flash', options: {} },
    permissions
  }
} as AdapterInstallation

describe('provisionFirstRun completion boundary', () => {
  const cases: Array<{
    label: string
    adapterKind: AdapterPermissionConfig['adapterKind']
    defaults: AdapterPermissionConfig['values']
    expected: AdapterPermissionConfig['values']
    resume?: boolean
  }> = [
    { label: 'fresh Pi', adapterKind: 'pi', defaults: {}, expected: { loom_file_access: 'workspace_workflow' } },
    { label: 'other Pi options', adapterKind: 'pi', defaults: { extra: true }, expected: { extra: true, loom_file_access: 'workspace_workflow' } },
    { label: 'explicit native', adapterKind: 'pi', defaults: { loom_file_access: 'native' }, expected: { loom_file_access: 'native' } },
    { label: 'explicit guarded mode', adapterKind: 'pi', defaults: { loom_file_access: { mode: 'workspace_read_only' } }, expected: { loom_file_access: { mode: 'workspace_read_only' } } },
    { label: 'other adapter', adapterKind: 'codex-cli', defaults: {}, expected: {} },
    { label: 'existing checkpoint', adapterKind: 'pi', defaults: { loom_file_access: 'workspace_read_write' }, expected: {}, resume: true }
  ]

  it.each(cases)('$label: preserves permissions from checkpoint through runtime.set before completing', async ({ adapterKind, defaults, expected, resume }) => {
    const order: string[] = []
    let snapshot = inProgress()
    snapshot.runtimeSelection = { ...snapshot.runtimeSelection!, adapterKind }
    const defaultPermissions = { ...permissions, adapterKind, values: defaults }
    const runtimeInstallation = {
      ...installation, adapterKind,
      memberRuntimeDefaults: { ...installation.memberRuntimeDefaults!, adapterKind, permissions: defaultPermissions }
    }
    const checkpoint = {
      interfaceLanguage: 'zh-CN' as const, memberCommandId: 'm1', runtimeCommandId: 'r1', campCommandId: 'c1',
      runtimePermissions: permissions,
      memberAgentId: null, memberVersionBeforeRuntime: null, memberVersionAfterRuntime: null, runtimeCopies: null, quickChatThreadId: null
    }
    if (resume) snapshot.provisioning = checkpoint
    const completeSnapshot = {
      schemaVersion: 4 as const,
      status: 'completed' as const,
      origin: 'onboarding' as const,
      completedAt: new Date().toISOString(),
      selectedMemberRole: null,
      memberAgentId: 'agent-1',
      quickChatThreadId: 'thread-1'
    }
    const onboarding = {
      beginProvisioning: vi.fn(async (_selection: OnboardingRuntimeSelection, runtimePermissions: AdapterPermissionConfig) => {
        snapshot = { ...snapshot, provisioning: snapshot.provisioning ?? { ...checkpoint, runtimePermissions } }
        order.push('begin')
        return snapshot
      }),
      recordProvisionedMember: vi.fn(async () => {
        snapshot = { ...snapshot, provisioning: { ...snapshot.provisioning!, memberAgentId: 'agent-1', memberVersionBeforeRuntime: 1 } }
        order.push('member')
        return snapshot
      }),
      recordProvisionedRuntime: vi.fn(async () => {
        snapshot = { ...snapshot, provisioning: { ...snapshot.provisioning!, memberVersionAfterRuntime: 2 } }
        order.push('runtime')
        return snapshot
      }),
      prepareRuntimeCopies: vi.fn(async () => {
        snapshot = { ...snapshot, provisioning: { ...snapshot.provisioning!, runtimeCopies: [] } }
        order.push('copies')
        return snapshot
      }),
      recordRuntimeCopy: vi.fn(),
      recordProvisionedThread: vi.fn(async () => {
        snapshot = { ...snapshot, provisioning: { ...snapshot.provisioning!, quickChatThreadId: 'thread-1' } }
        order.push('thread')
        return snapshot
      }),
      complete: vi.fn(async () => { order.push('complete'); return completeSnapshot })
    }
    const request = vi.fn(async (method: string): Promise<any> => {
      if (method === 'members.list') return [{ agentId: 'agent-1', version: 1, presence: 'active', removedAt: null, isBuiltinPiPrimary: true }]
      if (method === 'members.runtime.set') return { status: 'applied', payload: { version: 2 } }
      if (method === 'threads.create') { order.push('create-thread'); return { status: 'applied', payload: { threadId: 'thread-1' }, resultEntity: { entityId: 'thread-1' } } }
      throw new Error(method)
    })
    const result = await provisionFirstRun({
      request,
      onboarding,
      desktopSession: { commitRestorableLocation: async () => { order.push('location') } }
    }, snapshot, [runtimeInstallation], () => undefined, 'zh-CN', async ({ quickChatThreadId }) => {
      order.push(`first-message:${quickChatThreadId}`)
    })
    const expectedPermissions = { ...permissions, adapterKind, values: expected }
    expect(onboarding.beginProvisioning).toHaveBeenCalledWith(snapshot.runtimeSelection, expectedPermissions, 'zh-CN')
    expect(request).toHaveBeenCalledWith('members.runtime.set', {
      commandId: 'r1',
      command: expect.objectContaining({ agentId: 'agent-1', permissions: expectedPermissions })
    })
    expect(result.quickChatThreadId).toBe('thread-1')
    expect(order).toEqual(['begin', 'member', 'runtime', 'copies', 'create-thread', 'thread', 'location', 'first-message:thread-1', 'complete'])
  })
})
