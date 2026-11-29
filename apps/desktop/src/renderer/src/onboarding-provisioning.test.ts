import { describe, expect, it, vi } from 'vitest'
import type {
  AdapterInstallation,
  AgentProfile,
  CoreMethod,
  OnboardingProvisioningOperation,
  OnboardingSnapshot,
  StoredCommandResult
} from '@contracts'
import {
  FIRST_RUN_CAMP_TITLE,
  provisionFirstRun,
  type OnboardingProvisioningApi
} from './onboarding-provisioning'

type InProgress = Extract<OnboardingSnapshot, { status: 'in_progress' }>

// A fresh library seeds exactly one lead member ("Pi 主助手"). Provisioning must
// use that existing member and never manufacture a preset roster.
function seededLeadMember(): AgentProfile {
  return {
    agentId: 'agent-pi',
    displayName: 'Pi 主助手',
    avatarRef: null,
    accent: '#5A6B7C',
    teamRole: '内置主助手',
    professionalResponsibilities: '负责把用户目标拆解为可执行的成员任务，跟踪执行结果并如实回报，不代替用户接受成果。',
    personalityTraits: [],
    workingPrinciples: '先确认目标与边界，再派工；只报告已核实的结果。',
    growthTopic: '持续改进派工与验收流程。',
    defaultCapabilities: ['task.create', 'task.update', 'agent_run.create'],
    presence: 'present',
    runtimeConfiguration: null,
    runtimeReadiness: { status: 'ready', blockers: [] },
    memberOrder: 0,
    version: 3,
    createdAt: '2026-08-17T00:00:00.000Z',
    updatedAt: '2026-08-17T00:00:00.000Z',
    removedAt: null
  }
}

function explicitlyCreatedMember(agentId: string, displayName: string, memberOrder: number): AgentProfile {
  return {
    ...seededLeadMember(),
    agentId,
    displayName,
    teamRole: 'Implementation',
    memberOrder,
    version: 5
  }
}

describe('first-run provisioning', () => {
  it('attaches the selected Runtime to the single existing member, creates a durable Thread, then completes', async () => {
    const events: string[] = []
    const harness = onboardingHarness(events)

    const result = await provisionFirstRun(harness.api, harness.snapshot, [customCodexInstallation(), codexInstallation()])

    expect(result).toMatchObject({
      memberAgentId: 'agent-pi',
      quickChatThreadId: 'camp-first',
      snapshot: {
        status: 'completed',
        origin: 'onboarding',
        selectedMemberRole: null
      }
    })
    expect(harness.requests).toHaveLength(3)
    expect(harness.requests[0]).toEqual({ method: 'members.list', params: undefined })
    expect(harness.requests[1]).toEqual({
      method: 'members.runtime.set',
      params: {
        commandId: 'runtime-command',
        command: {
          agentId: 'agent-pi',
          expectedVersion: 3,
          adapterKind: 'codex-cli',
          model: { mode: 'runtime_default' },
          permissions: {
            adapterKind: 'codex-cli',
            schemaVersion: 7,
            values: { sandbox_mode: 'workspace-write', approval_policy: 'on-request' }
          }
        }
      }
    })
    expect(harness.requests[2]).toEqual({
      method: 'threads.create',
      params: {
        commandId: 'camp-command',
        name: FIRST_RUN_CAMP_TITLE,
        workspace: null,
        memberAgentIds: ['agent-pi'],
        defaultLeadAgentId: 'agent-pi',
        collaborationMode: 'peer',
        activationState: 'active'
      }
    })
    expect(harness.requests.some(({ method }) => method === 'members.create')).toBe(false)
    expect(harness.requests.some(({ method }) => method === 'members.update')).toBe(false)
    expect(events).toEqual([
      'begin',
      'request:members.list',
      'checkpoint:member',
      'request:members.runtime.set',
      'checkpoint:runtime',
      'checkpoint:copies',
      'request:threads.create',
      'checkpoint:camp',
      'commit:camp-first',
      'complete'
    ])
  })

  it('resumes from persisted checkpoints without replaying completed stages', async () => {
    const events: string[] = []
    const harness = onboardingHarness(events, {
      memberAgentId: 'agent-pi',
      memberVersionBeforeRuntime: 3,
      memberVersionAfterRuntime: 4,
      runtimeCopies: []
    })

    await provisionFirstRun(harness.api, harness.snapshot, [], () => undefined, 'en')

    expect(harness.requests.map(({ method }) => method)).toEqual(['threads.create'])
    expect(events).toEqual([
      'begin',
      'request:threads.create',
      'checkpoint:camp',
      'commit:camp-first',
      'complete'
    ])
  })

  it('persists the empty Runtime-copy plan exactly once', async () => {
    const events: string[] = []
    const harness = onboardingHarness(events, {
      memberAgentId: 'agent-pi',
      memberVersionBeforeRuntime: 3,
      memberVersionAfterRuntime: 4
    })
    const checkpoints: Array<OnboardingProvisioningOperation | null> = []

    await provisionFirstRun(harness.api, harness.snapshot, [], (snapshot) => {
      checkpoints.push(snapshot.status === 'in_progress' ? snapshot.provisioning : null)
    })

    expect(harness.requests.map(({ method }) => method)).toEqual(['threads.create'])
    expect(harness.requests[0].params).toMatchObject({ commandId: 'camp-command' })
    const afterCopies = checkpoints.find((operation) => operation !== null && operation.runtimeCopies !== null)
    expect(afterCopies?.runtimeCopies).toEqual([])
    expect(afterCopies?.quickChatThreadId).toBeNull()
    expect(events).toEqual([
      'begin',
      'checkpoint:copies',
      'request:threads.create',
      'checkpoint:camp',
      'commit:camp-first',
      'complete'
    ])
  })

  it('uses the first present member without assuming any preset roster', async () => {
    const members = [
      explicitlyCreatedMember('agent-neutral-1', '中性队员一', 1),
      { ...explicitlyCreatedMember('agent-neutral-2', '中性队员二', 2), presence: 'removed' as const, removedAt: '2026-09-30T00:00:00Z' },
      explicitlyCreatedMember('agent-neutral-3', '中性队员三', 3)
    ]
    const harness = onboardingHarness([], {}, members)
    const checkpoints: Array<OnboardingProvisioningOperation | null> = []

    const result = await provisionFirstRun(harness.api, harness.snapshot, [codexInstallation()], (snapshot) => {
      checkpoints.push(snapshot.status === 'in_progress' ? snapshot.provisioning : null)
    })

    expect(result.memberAgentId).toBe('agent-neutral-1')
    expect(harness.requests.find(({ method }) => method === 'members.runtime.set')?.params)
      .toMatchObject({ command: { agentId: 'agent-neutral-1', expectedVersion: 5 } })
    expect(harness.requests.find(({ method }) => method === 'threads.create')?.params)
      .toMatchObject({ memberAgentIds: ['agent-neutral-1'] })
    const copies = checkpoints.filter((operation) => operation !== null && operation.runtimeCopies !== null).at(-1)?.runtimeCopies
    expect(copies).toEqual([])
    expect(harness.requests.filter(({ method }) => method === 'members.create')).toHaveLength(0)
  })

  it('fails clearly when the library has no member yet', async () => {
    const harness = onboardingHarness([], {}, [])
    await expect(provisionFirstRun(harness.api, harness.snapshot, [codexInstallation()]))
      .rejects.toThrow('还没有可用的队员')
    expect(harness.requests.map(({ method }) => method)).toEqual(['members.list'])
    expect((harness.current() as InProgress).provisioning?.memberAgentId).toBeNull()
  })

  it('recovers a Runtime commit before its checkpoint by replaying the same durable command', async () => {
    const seed = seededLeadMember()
    const harness = onboardingHarness([], {}, [seed])
    const request = harness.api.request.bind(harness.api)
    let applied: unknown = null
    harness.api.request = async <T>(method: CoreMethod, params?: unknown): Promise<T> => {
      const result = await request<T>(method, params)
      if (method === 'members.runtime.set') {
        if (applied !== null) return applied as T
        // Core applies the durable command before the Renderer reply arrives.
        applied = result
        throw new Error('reply lost after commit')
      }
      return result
    }

    await expect(provisionFirstRun(harness.api, harness.snapshot, [codexInstallation()]))
      .rejects.toThrow('reply lost after commit')
    expect((harness.current() as InProgress).provisioning).toMatchObject({
      memberAgentId: 'agent-pi',
      memberVersionBeforeRuntime: 3,
      memberVersionAfterRuntime: null
    })

    await provisionFirstRun(harness.api, harness.current() as InProgress, [])

    expect(harness.requests.filter(({ method }) => method === 'members.runtime.set')).toHaveLength(2)
    for (const replay of harness.requests.filter(({ method }) => method === 'members.runtime.set')) {
      expect(replay.params).toMatchObject({
        commandId: 'runtime-command',
        command: { agentId: 'agent-pi', expectedVersion: 3 }
      })
    }
    expect(harness.current()).toMatchObject({
      status: 'completed',
      origin: 'onboarding',
      memberAgentId: 'agent-pi'
    })
  })

  it('re-records the member checkpoint after a lost reply without touching identity', async () => {
    const seed = seededLeadMember()
    const harness = onboardingHarness([], {}, [seed])
    const request = harness.api.request.bind(harness.api)
    let listed = 0
    harness.api.request = async <T>(method: CoreMethod, params?: unknown): Promise<T> => {
      if (method === 'members.list') listed++
      const result = await request<T>(method, params)
      if (method === 'members.list' && listed === 1) {
        throw new Error('members.list reply lost')
      }
      return result
    }

    await expect(provisionFirstRun(harness.api, harness.snapshot, [codexInstallation()]))
      .rejects.toThrow('members.list reply lost')
    expect((harness.current() as InProgress).provisioning?.memberAgentId).toBeNull()

    await provisionFirstRun(harness.api, harness.current() as InProgress, [])

    expect(harness.requests.find(({ method }) => method === 'members.runtime.set')?.params)
      .toMatchObject({ command: { agentId: 'agent-pi', expectedVersion: 3 } })
    expect(harness.requests.some(({ method }) => method === 'members.update')).toBe(false)
  })

  it.each([
    { installations: [], expected: '没有可用的默认权限配置' },
    {
      installations: [{ ...codexInstallation(), memberRuntimeDefaults: null }],
      expected: '没有可用的默认权限配置'
    },
    {
      installations: [{
        ...codexInstallation(),
        memberRuntimeDefaults: {
          adapterKind: 'codex-cli' as const,
          model: { mode: 'runtime_default' as const },
          permissions: { adapterKind: 'cursor-agent' as const, schemaVersion: 1, values: {} }
        }
      }],
      expected: '智能体与权限配置不匹配'
    }
  ])('rejects $expected before any durable command', async ({ installations, expected }) => {
    const harness = onboardingHarness([])
    await expect(provisionFirstRun(harness.api, harness.snapshot, installations))
      .rejects.toThrow(expected)
    expect(harness.events).toEqual([])
  })

  it('rejects a saved permission set that no longer matches the selection', async () => {
    const harness = onboardingHarness([], {
      memberAgentId: 'agent-pi',
      memberVersionBeforeRuntime: 3,
      runtimePermissions: { ...codexPermissions(), adapterKind: 'cursor-agent' }
    })
    await expect(provisionFirstRun(harness.api, harness.snapshot, [codexInstallation()]))
      .rejects.toThrow('已保存的智能体与权限配置不匹配')
    expect(harness.events).toEqual([])
  })

  it('does not mark training complete until the fourth-page location is restorable', async () => {
    const events: string[] = []
    const harness = onboardingHarness(events, {
      memberAgentId: 'agent-pi',
      memberVersionBeforeRuntime: 3,
      memberVersionAfterRuntime: 4,
      quickChatThreadId: 'camp-first',
      runtimeCopies: []
    })
    harness.api.desktopSession.commitRestorableLocation = vi.fn(async () => {
      events.push('commit:failed')
      throw new Error('disk unavailable')
    })

    await expect(
      provisionFirstRun(harness.api, harness.snapshot, [])
    ).rejects.toThrow('disk unavailable')
    expect(events).toEqual(['begin', 'commit:failed'])
    expect(harness.current().status).toBe('in_progress')
  })
})

function onboardingHarness(
  events: string[],
  checkpoints: Partial<OnboardingProvisioningOperation> = {},
  members: AgentProfile[] = [seededLeadMember()]
): {
  api: OnboardingProvisioningApi
  snapshot: InProgress
  requests: Array<{ method: CoreMethod; params: unknown }>
  events: string[]
  current(): OnboardingSnapshot
} {
  const operation: OnboardingProvisioningOperation = {
    interfaceLanguage: 'zh-CN',
    memberCommandId: 'member-command',
    runtimeCommandId: 'runtime-command',
    campCommandId: 'camp-command',
    runtimePermissions: codexPermissions(),
    memberAgentId: null,
    memberVersionBeforeRuntime: null,
    memberVersionAfterRuntime: null,
    runtimeCopies: null,
    quickChatThreadId: null,
    ...checkpoints
  }
  let current: OnboardingSnapshot = {
    schemaVersion: 4,
    status: 'in_progress',
    step: 'runtime',
    selectedMemberRole: null,
    runtimeSelection: {
      adapterKind: 'codex-cli',
      model: { mode: 'runtime_default' }
    },
    provisioning: checkpoints.memberAgentId || checkpoints.quickChatThreadId ? operation : null
  }
  const snapshot = current as InProgress
  const requests: Array<{ method: CoreMethod; params: unknown }> = []
  const api: OnboardingProvisioningApi = {
    async request<T>(method: CoreMethod, params?: unknown): Promise<T> {
      requests.push({ method, params })
      events.push(`request:${method}`)
      if (method === 'members.list') return members as T
      const command = (params as { command: { agentId: string; expectedVersion: number } })?.command
      const result = method === 'members.runtime.set'
        ? commandResult(method, { agentId: command.agentId, version: command.expectedVersion + 1 }, 'agent_profile', command.agentId)
        : commandResult(method, { threadId: 'camp-first' }, 'camp', 'camp-first')
      return result as T
    },
    onboarding: {
      async beginProvisioning(_selection, runtimePermissions, interfaceLanguage): Promise<OnboardingSnapshot> {
        events.push('begin')
        if (current.status !== 'in_progress') throw new Error('not in progress')
        if (current.provisioning) {
          expect(runtimePermissions).toEqual(current.provisioning.runtimePermissions)
        }
        current = {
          ...current,
          provisioning: current.provisioning ?? { ...operation, runtimePermissions, interfaceLanguage }
        }
        return current
      },
      async recordProvisionedMember(agentId, version): Promise<OnboardingSnapshot> {
        events.push('checkpoint:member')
        current = updateOperation(current, {
          memberAgentId: agentId,
          memberVersionBeforeRuntime: version
        })
        return current
      },
      async recordProvisionedRuntime(version): Promise<OnboardingSnapshot> {
        events.push('checkpoint:runtime')
        current = updateOperation(current, { memberVersionAfterRuntime: version })
        return current
      },
      async prepareRuntimeCopies(targets): Promise<OnboardingSnapshot> {
        events.push('checkpoint:copies')
        expect(Array.isArray(targets)).toBe(true)
        current = updateOperation(current, {
          runtimeCopies: targets.map((target) => ({ ...target, commandId: `copy:${target.agentId}`, status: 'pending' as const }))
        })
        return current
      },
      async recordRuntimeCopy(): Promise<OnboardingSnapshot> {
        events.push('checkpoint:copy')
        return current
      },
      async recordProvisionedThread(threadId): Promise<OnboardingSnapshot> {
        events.push('checkpoint:camp')
        current = updateOperation(current, { quickChatThreadId: threadId })
        return current
      },
      async complete(): Promise<OnboardingSnapshot> {
        events.push('complete')
        const operation = (current as InProgress).provisioning
        current = {
          schemaVersion: 4,
          status: 'completed',
          origin: 'onboarding',
          completedAt: '2026-08-23T00:00:00.000Z',
          selectedMemberRole: null,
          memberAgentId: operation?.memberAgentId ?? null,
          quickChatThreadId: operation?.quickChatThreadId ?? null
        }
        return current
      }
    },
    desktopSession: {
      async commitRestorableLocation(location): Promise<void> {
        events.push(`commit:${location.kind === 'camp' ? location.threadId : String(location.kind)}`)
      }
    }
  }
  return {
    api,
    snapshot,
    requests,
    events,
    current: () => current
  }
}

function updateOperation(
  snapshot: OnboardingSnapshot,
  patch: Partial<OnboardingProvisioningOperation>
): OnboardingSnapshot {
  if (snapshot.status !== 'in_progress' || !snapshot.provisioning) throw new Error('no provisioning checkpoint')
  return { ...snapshot, provisioning: { ...snapshot.provisioning, ...patch } }
}

function commandResult(
  method: CoreMethod,
  payload: Record<string, unknown>,
  entityType: string,
  entityId: string
): StoredCommandResult {
  return {
    commandId: `${method}-id`,
    commandType: method,
    status: 'applied',
    code: `${method}.applied`,
    payload,
    resultEntity: { entityType, entityId },
    recordedAt: '2026-08-17T00:00:00.000Z'
  }
}

function codexPermissions() {
  return {
    adapterKind: 'codex-cli' as const,
    schemaVersion: 7,
    values: { sandbox_mode: 'workspace-write', approval_policy: 'on-request' }
  }
}

function codexInstallation(): AdapterInstallation {
  return {
    id: 'managed-codex',
    adapterKind: 'codex-cli',
    executablePath: '/usr/local/bin/codex',
    commandName: 'codex',
    installationClass: 'managed_default',
    source: 'inherited_path',
    authScope: 'default',
    enabled: true,
    generation: 1,
    pathState: 'valid',
    version: 1,
    referencedProfileCount: 0,
    snapshot: null,
    modelCatalog: {
      status: 'unavailable', observedAt: null, revalidateAfter: null, expiresAt: null
    },
    memberRuntimeDefaults: {
      adapterKind: 'codex-cli',
      model: { mode: 'runtime_default' },
      permissions: codexPermissions()
    },
    lastProbeAttempt: null,
    relocationHistory: [],
    createdAt: '2026-08-17T00:00:00.000Z',
    updatedAt: '2026-08-17T00:00:00.000Z'
  }
}

function customCodexInstallation(): AdapterInstallation {
  return {
    ...codexInstallation(),
    id: 'custom-codex',
    installationClass: 'custom',
    memberRuntimeDefaults: null
  }
}
