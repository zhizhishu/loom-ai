import { uiAttribute } from './interface-language'
import type {
  AdapterKind,
  AgentProfile,
  HostPlatformKey,
  ProductRuntimeAvailability,
  RuntimePlatformAdmission,
  RuntimeStartupInspection
} from '@contracts'

export type RuntimeUserStatus =
  | 'unconfigured'
  | 'checking'
  | 'available'
  | 'authentication_required'
  | 'not_installed'
  | 'version_unsupported'
  | 'unavailable'
  | 'not_qualified'
  | 'unsupported'
  /** Explicit operator policy: detect only, never launch. */
  | 'disabled'
  | 'unknown'

export interface RuntimeStatusPresentation {
  status: RuntimeUserStatus
  label: string
  detail: string | null
}

function publicFailureDetail(
  availability: ProductRuntimeAvailability,
  fallback: string
): string {
  const failure = availability.failure
  if (!failure) return fallback
  const detail = failure.detail?.trim()
  return detail && detail !== failure.summary
    ? `${failure.summary}\n${detail}`
    : failure.summary
}

function incompatibleRuntimeDetail(availability: ProductRuntimeAvailability): string {
  const fallback = availability.reportedVersion
    ? uiAttribute('这个版本（{0}）暂不支持，请更新后再试。', availability.reportedVersion)
    : uiAttribute('当前版本缺少需要的功能，请更新后再试。')
  const detail = publicFailureDetail(availability, fallback)
  if (availability.runtimeKind === 'pi' && !detail.includes('Pi 1.8.0 或更高版本')) {
    return `${detail}\n${uiAttribute('请使用 Pi 1.8.0 或更高版本。')}`
  }
  if (availability.runtimeKind === 'deepseek-harness' && !detail.includes('0.2.0-rc.2')) {
    return `${detail}\n${uiAttribute('DSH 需要 0.2.0-rc.2 或更高版本。')}`
  }
  return detail
}

const STATUS_LABELS: Record<RuntimeUserStatus, string> = {
  unconfigured: '未配置智能体',
  checking: '正在检查…',
  available: '可用',
  authentication_required: '请检查登录或密钥',
  not_installed: '未检测到',
  version_unsupported: '版本不支持',
  unavailable: '不可用',
  not_qualified: '当前平台尚未验证',
  unsupported: '此平台不支持',
  disabled: '已禁用',
  unknown: '暂时无法确认'
}

function presentation(
  status: RuntimeUserStatus,
  detail: string | null = null
): RuntimeStatusPresentation {
  return { status, label: uiAttribute(STATUS_LABELS[status]), detail }
}

export function runtimeAvailabilityPresentation(
  availability: ProductRuntimeAvailability | null,
  pending = false
): RuntimeStatusPresentation {
  if (!availability) {
    return pending
      ? presentation('checking')
      : presentation('unknown', uiAttribute('还没找到启动程序。'))
  }

  switch (availability.status) {
    case 'detecting':
    case 'checking':
      return presentation('checking')
    case 'found_uninspected':
    case 'light_ready':
    case 'installed_unverified':
      return presentation('available')
    case 'ready':
      if (availability.runtimeKind === 'zcode-app') {
        return presentation(
          'available',
          uiAttribute('已加载本机原生配置并连接成功；本次检查未调用模型，生成能力、余额和高级能力将在实际任务中确认。')
        )
      }
      return presentation(
        'available',
        availability.checking ? uiAttribute('正在重新检查，暂时沿用上次的结果。') : null
      )
    case 'refresh_failed_using_last_success':
      return presentation(
        'available',
        uiAttribute('刷新失败，暂时沿用上次的结果。')
      )
    case 'authentication_required':
      return presentation(
        'authentication_required',
        publicFailureDetail(availability, uiAttribute('请重新登录，或检查模型服务的 API 密钥。'))
      )
    case 'needs_attention':
      return {
        status: 'unavailable',
        label: uiAttribute('需要处理'),
        detail: publicFailureDetail(
          availability,
          uiAttribute('上次检查未完成。请点「重新发现」，再检查一次。')
        )
      }
    case 'missing':
    case 'path_missing':
      return presentation(
        'not_installed',
        publicFailureDetail(availability, uiAttribute('没找到程序。请确认已安装，或在连接设置里指定程序路径。'))
      )
    case 'incompatible':
      return presentation(
        'version_unsupported',
        incompatibleRuntimeDetail(availability)
      )
    case 'disabled':
      return presentation('unavailable', uiAttribute('这个引擎已停用。'))
  }
}

// Finding a file is not evidence that its version or connection works.
export function runtimeStartupStatus(item: ProductRuntimeAvailability): RuntimeStartupInspection['status'] | null {
  switch (item.status) {
    case 'ready':
    case 'authentication_required':
    case 'missing':
      return item.status
    case 'path_missing':
      return 'missing'
    case 'needs_attention':
    case 'incompatible':
    case 'disabled':
      return 'check_failed'
    default:
      return item.discovery.executablePath ? 'recognized' : null
  }
}

export function runtimePlatformAdmissionFor(
  hostPlatform: HostPlatformKey | null,
  admissions: readonly RuntimePlatformAdmission[],
  runtimeKind: AdapterKind
): RuntimePlatformAdmission | null {
  if (!hostPlatform) return null
  return admissions.find((row) => (
    row.platform === hostPlatform && row.runtimeKind === runtimeKind
  )) ?? null
}

export function runtimePlatformAdmissionAllowsUse(
  admission: RuntimePlatformAdmission | null
): boolean {
  return admission?.status === 'qualified' || admission?.status === 'preview'
}

export function runtimeProductPresentation(
  admission: RuntimePlatformAdmission | null,
  availability: ProductRuntimeAvailability | null,
  pending = false
): RuntimeStatusPresentation {
  if (!admission) {
    return pending
      ? presentation('checking')
      : presentation('unknown', uiAttribute('还不能确定这台电脑能否使用这个引擎。'))
  }
  if (admission.status === 'not_qualified') {
    const windows = admission.platform === 'windows-x64'
    return {
      status: 'not_qualified',
      label: windows ? uiAttribute('Windows 尚未验证') : uiAttribute('当前平台尚未验证'),
      detail: windows
        ? uiAttribute('这个引擎在 Windows 上还没验证完，不用重新安装或登录。')
        : uiAttribute('这个引擎在当前系统上还没验证完，不用重新安装或登录。')
    }
  }
  if (admission.status === 'unsupported') {
    return presentation('unsupported', uiAttribute('这个引擎不支持当前系统。'))
  }
  if (admission.status === 'disabled') {
    return presentation(
      'disabled',
      uiAttribute('这台电脑已禁用这个引擎。LOOM 可以找到它，但不会启动它。')
    )
  }
  const availabilityPresentation = runtimeAvailabilityPresentation(availability, pending)
  if (admission.status !== 'preview') return availabilityPresentation
  const previewDetail = uiAttribute('这个引擎和当前系统的兼容性还在验证中。')
  return {
    ...availabilityPresentation,
    detail: availabilityPresentation.detail
      ? `${previewDetail}\n${availabilityPresentation.detail}`
      : previewDetail
  }
}

export function memberRuntimePresentation(
  agent: AgentProfile,
  selectedRuntimeKind: AdapterKind | null,
  availability: ProductRuntimeAvailability | null,
  pending = false,
  admission: RuntimePlatformAdmission | null = null,
  platformAdmissionKnown = false
): RuntimeStatusPresentation {
  if (!selectedRuntimeKind) return presentation('unconfigured')

  const availabilityStatus = admission || platformAdmissionKnown
    ? runtimeProductPresentation(admission, availability, pending)
    : runtimeAvailabilityPresentation(availability, pending)
  const isPersistedSelection =
    selectedRuntimeKind === agent.runtimeConfiguration?.adapterKind

  if (!isPersistedSelection || ((admission || platformAdmissionKnown) && !runtimePlatformAdmissionAllowsUse(admission))) {
    return availabilityStatus
  }

  const readiness = agent.runtimeReadiness.status
  if (readiness === 'ready' || readiness === 'light_ready' || readiness === 'installed_unverified') {
    if (availabilityStatus.status !== 'checking' && availabilityStatus.status !== 'unknown') return availabilityStatus
    return presentation(
      'available',
      availabilityStatus.status === 'checking'
        ? uiAttribute('正在重新检查，暂时沿用上次的结果。')
        : null
    )
  }

  const blockerCodes = new Set(agent.runtimeReadiness.blockers.map((blocker) => blocker.code))
  if (blockerCodes.has('runtime_authentication_required')) {
    return presentation('authentication_required', uiAttribute('请重新登录，或检查模型服务的 API 密钥。'))
  }

  if (agent.runtimeReadiness.status === 'needs_attention') {
    const environmentBlocker = [
      'runtime_probe_required',
      'runtime_snapshot_stale',
      'adapter_installation_missing',
      'adapter_installation_disabled'
    ].some((code) => blockerCodes.has(code))
    if (!environmentBlocker) {
      return presentation(
        'unavailable',
        uiAttribute('请检查模型、参数和权限，然后重新保存。')
      )
    }
  }

  if (
    availabilityStatus.status !== 'available'
    && availabilityStatus.status !== 'unknown'
  ) {
    return availabilityStatus
  }

  if (agent.runtimeReadiness.status === 'needs_attention') {
    return presentation(
      'unavailable',
      uiAttribute('请检查模型、参数和权限，然后重新保存。')
    )
  }
  return presentation('unavailable')
}

export function runtimeReadinessLabel(
  status: AgentProfile['runtimeReadiness']['status']
): string | null {
  return ({
    runtime_not_configured: uiAttribute('未配置智能体'),
    needs_attention: uiAttribute('不可用'),
    light_ready: null,
    installed_unverified: null,
    ready: null
  })[status]
}
