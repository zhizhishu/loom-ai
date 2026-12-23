import { uiAttribute } from './interface-language'
import type {
  AdapterInstallation,
  AdapterPermissionConfig,
  AgentProfile,
  CoreMethod,
  InterfaceLanguage,
  OnboardingApi,
  OnboardingSnapshot,
  RestorableLocation,
  StoredCommandResult
} from '@contracts'
import {
  runtimeEditorInstallation,
  runtimeModelSelectionAvailable
} from './runtime-installation-selection'
import { FIRST_RUN_CAMP_TITLE } from './camp-title'

export { FIRST_RUN_CAMP_TITLE } from './camp-title'

type InProgressOnboarding = Extract<OnboardingSnapshot, { status: 'in_progress' }>
type CompletedOnboarding = Extract<OnboardingSnapshot, { status: 'completed' }>

export interface OnboardingProvisioningApi {
  request<T>(method: CoreMethod, params?: unknown): Promise<T>
  onboarding: Pick<OnboardingApi,
    | 'beginProvisioning'
    | 'recordProvisionedMember'
    | 'recordProvisionedRuntime'
    | 'prepareRuntimeCopies'
    | 'recordRuntimeCopy'
    | 'recordProvisionedThread'
    | 'complete'
  >
  desktopSession: {
    commitRestorableLocation(location: RestorableLocation): Promise<void>
  }
}

export interface OnboardingProvisioningResult {
  snapshot: CompletedOnboarding
  memberAgentId: string
  quickChatThreadId: string
}

export async function provisionFirstRun(
  api: OnboardingProvisioningApi,
  initialSnapshot: InProgressOnboarding,
  installations: AdapterInstallation[],
  onCheckpoint: (snapshot: OnboardingSnapshot) => void = () => undefined,
  language: InterfaceLanguage = 'zh-CN',
  beforeComplete?: (result: { memberAgentId: string; quickChatThreadId: string }) => Promise<void>
): Promise<OnboardingProvisioningResult> {
  if (initialSnapshot.step !== 'runtime') {
    throw new Error(uiAttribute('首次引导还没有准备好初始化。'))
  }
  if (!initialSnapshot.runtimeSelection?.model) {
    throw new Error(uiAttribute('请先完成智能体与模型配置。'))
  }

  let runtimePermissions: AdapterPermissionConfig
  if (initialSnapshot.provisioning) {
    runtimePermissions = initialSnapshot.provisioning.runtimePermissions
    if (runtimePermissions.adapterKind !== initialSnapshot.runtimeSelection.adapterKind) {
      throw new Error(uiAttribute('已保存的智能体与权限配置不匹配。'))
    }
  } else {
    const installation = runtimeEditorInstallation(
      installations,
      initialSnapshot.runtimeSelection.adapterKind
    )
    if (!installation?.memberRuntimeDefaults) {
      throw new Error(uiAttribute('当前智能体没有可用的默认权限配置。'))
    }
    if (
      installation.memberRuntimeDefaults.adapterKind !== initialSnapshot.runtimeSelection.adapterKind
      || installation.memberRuntimeDefaults.permissions.adapterKind
        !== initialSnapshot.runtimeSelection.adapterKind
    ) {
      throw new Error(uiAttribute('智能体与权限配置不匹配。'))
    }
    if (!runtimeModelSelectionAvailable(installation, initialSnapshot.runtimeSelection.model)) {
      throw new Error(uiAttribute('已选模型不在当前智能体的可用目录中。'))
    }
    runtimePermissions = installation.memberRuntimeDefaults.permissions
    // Pick a default only before the first durable command. Replays keep its exact payload.
    if (runtimePermissions.adapterKind === 'pi' && !('loom_file_access' in runtimePermissions.values)) {
      runtimePermissions = {
        ...runtimePermissions,
        values: { ...runtimePermissions.values, loom_file_access: 'workspace_workflow' }
      }
    }
  }

  let current = requireProvisioningSnapshot(
    await api.onboarding.beginProvisioning(initialSnapshot.runtimeSelection, runtimePermissions, initialSnapshot.provisioning?.interfaceLanguage ?? language)
  )
  onCheckpoint(current)
  language = current.provisioning.interfaceLanguage

  // No preset roster exists: a fresh library seeds exactly one lead member and
  // provisioning attaches the selected Runtime to that existing member only.
  // It never creates members and never copies configuration to other profiles.
  if (!current.provisioning.memberAgentId) {
    const existingMembers = await api.request<AgentProfile[]>('members.list')
    const member = firstPresentMember(existingMembers)
    if (!member) {
      throw new Error(uiAttribute('还没有可用的队员，请重启应用后重试。'))
    }
    current = requireProvisioningSnapshot(
      await api.onboarding.recordProvisionedMember(member.agentId, member.version)
    )
    onCheckpoint(current)
  }

  const memberAgentId = current.provisioning.memberAgentId
  const memberVersionBeforeRuntime = current.provisioning.memberVersionBeforeRuntime
  if (!memberAgentId || memberVersionBeforeRuntime === null) {
    throw new Error(uiAttribute('队员检查点不完整。'))
  }

  if (current.provisioning.memberVersionAfterRuntime === null) {
    const selection = current.runtimeSelection
    if (!selection?.model) throw new Error(uiAttribute('已保存的模型选择不完整。'))
    const result = await api.request<StoredCommandResult>('members.runtime.set', {
      commandId: current.provisioning.runtimeCommandId,
      command: {
        agentId: memberAgentId,
        expectedVersion: memberVersionBeforeRuntime,
        adapterKind: selection.adapterKind,
        model: selection.model,
        permissions: current.provisioning.runtimePermissions
      }
    })
    assertApplied(result, uiAttribute('保存队员运行配置'))
    const version = positiveVersion(result.payload.version)
    if (version === null) {
      throw new Error(uiAttribute('运行配置已保存，但返回的检查点不完整。'))
    }
    current = requireProvisioningSnapshot(
      await api.onboarding.recordProvisionedRuntime(version)
    )
    onCheckpoint(current)
  }

  if (current.provisioning.runtimeCopies === null) {
    // The durable plan is always empty: presets are gone, so no member ever
    // receives a copied Runtime configuration. An empty plan is still persisted
    // first so a restart never replays an unknown stage.
    current = requireProvisioningSnapshot(await api.onboarding.prepareRuntimeCopies([]))
    onCheckpoint(current)
  }

  for (const target of current.provisioning.runtimeCopies!) {
    if (target.status !== 'pending') continue
    const selection = current.runtimeSelection!
    // Replay the exact durable command after an unknown outcome. Never refresh
    // expectedVersion: a later user edit must win over this initial default.
    const result = await api.request<StoredCommandResult>('members.runtime.set', {
      commandId: target.commandId,
      command: {
        agentId: target.agentId,
        expectedVersion: target.expectedVersion,
        adapterKind: selection.adapterKind,
        model: selection.model,
        permissions: current.provisioning.runtimePermissions
      }
    })
    const changed = result.status === 'rejected' && [
      'agent_profile.version_conflict', 'version_conflict',
      'agent_profile.removed', 'agent_profile.not_found'
    ].includes(result.code)
    if (result.status !== 'rejected') {
      assertApplied(result, uiAttribute('保存队员运行配置'))
      if (result.payload.version !== target.expectedVersion + 1) {
        throw new Error(uiAttribute('运行配置已保存，但返回的检查点不完整。'))
      }
    }
    current = requireProvisioningSnapshot(await api.onboarding.recordRuntimeCopy(
      target.agentId, target.commandId,
      changed ? 'skipped' : result.status === 'rejected' ? 'retry' : 'applied'
    ))
    onCheckpoint(current)
    // Rejected commands are durably replayed by Core. Rotate only a known
    // rejection before exposing retry; transport failures retain the old ID.
    if (!changed) assertApplied(result, uiAttribute('保存队员运行配置'))
  }

  if (!current.provisioning.quickChatThreadId) {
    const result = await api.request<StoredCommandResult>('threads.create', {
      commandId: current.provisioning.campCommandId,
      name: FIRST_RUN_CAMP_TITLE,
      workspace: null,
      memberAgentIds: [memberAgentId],
      defaultLeadAgentId: memberAgentId,
      collaborationMode: 'peer',
      activationState: 'active'
    })
    assertApplied(result, uiAttribute('创建首次快速对话'))
    const threadId = result.resultEntity?.entityId ?? stringField(result.payload, 'threadId')
    if (!threadId) throw new Error(uiAttribute('快速对话已创建，但返回的 Thread ID 不完整。'))
    current = requireProvisioningSnapshot(
      await api.onboarding.recordProvisionedThread(threadId)
    )
    onCheckpoint(current)
  }

  const quickChatThreadId = current.provisioning.quickChatThreadId
  if (!quickChatThreadId) throw new Error(uiAttribute('快速对话检查点不完整。'))

  // The fourth page is optional. Persist its real Core location before marking
  // the mandatory training complete so a restart always has a durable place to resume.
  await api.desktopSession.commitRestorableLocation({ kind: 'camp', threadId: quickChatThreadId })
  await beforeComplete?.({ memberAgentId, quickChatThreadId })
  const completed = await api.onboarding.complete()
  if (completed.status !== 'completed' || completed.origin !== 'onboarding') {
    throw new Error(uiAttribute('首次引导完成状态不完整。'))
  }
  onCheckpoint(completed)
  return { snapshot: completed, memberAgentId, quickChatThreadId }
}

function firstPresentMember(members: AgentProfile[]): AgentProfile | null {
  const present = members.filter((member) =>
    member.presence !== 'removed'
    && member.removedAt === null
  )
  return present.find(member => member.isBuiltinPiPrimary === true) ?? null
}

function requireProvisioningSnapshot(snapshot: OnboardingSnapshot): InProgressOnboarding & {
  provisioning: NonNullable<InProgressOnboarding['provisioning']>
} {
  if (snapshot.status !== 'in_progress' || snapshot.step !== 'runtime' || !snapshot.provisioning) {
    throw new Error(uiAttribute('首次引导初始化检查点不完整。'))
  }
  return snapshot as InProgressOnboarding & {
    provisioning: NonNullable<InProgressOnboarding['provisioning']>
  }
}

function assertApplied(result: StoredCommandResult, action: string): void {
  if (result.status === 'applied') return
  const message = stringField(result.payload, 'message')
  throw new Error(message ?? uiAttribute('{0}未完成：{1}', action, result.code))
}

function stringField(value: Record<string, unknown>, key: string): string | null {
  return typeof value[key] === 'string' && value[key] ? value[key] as string : null
}

function positiveVersion(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}
