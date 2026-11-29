import { DEFAULT_APPEARANCE } from '../../shared/appearance'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type {
  AdapterInstallation,
  HealthStatus,
  OnboardingSnapshot,
  ProductRuntimeAvailability,
  RuntimePlatformAdmission,
  RuntimeModelCatalogView
} from '@contracts'
import {
  OnboardingFlow,
  onboardingHasUsableRuntime,
  onboardingRuntimeCanContinue,
  onboardingRuntimeSelectionFor,
  onboardingRuntimeSelectionReady
} from './OnboardingFlow'

type InProgress = Extract<OnboardingSnapshot, { status: 'in_progress' }>

describe('first-run onboarding flow', () => {
  it('renders a mandatory welcome with read-only progress and no skip', () => {
    const markup = renderOnboarding(snapshot('welcome'))
    expect(markup).toContain('欢迎来到 Rovai')
    expect(markup).toContain('选择语言与外观偏好')
    expect(markup).not.toContain('选择队员')
    expect(markup).not.toContain('跳过')
    expect(markup).not.toContain('onboarding-step')
    expect(markup).toContain('aria-label="第 1 步，共 2 步"')
  })

  it('hides back navigation once provisioning has started', () => {
    const idle = renderOnboarding({
      ...snapshot('runtime'),
      runtimeSelection: { adapterKind: 'codex-cli', model: { mode: 'runtime_default' } }
    }, 'ready', healthWithRuntime(readyAvailability(), qualifiedAdmission()), [codexInstallation()])
    expect(idle).toContain('onboarding-back')
    const provisioning = renderOnboarding({
      ...snapshot('runtime'),
      runtimeSelection: { adapterKind: 'codex-cli', model: { mode: 'runtime_default' } },
      provisioning: provisioningOperation()
    }, 'ready', healthWithRuntime(readyAvailability(), qualifiedAdmission()), [codexInstallation()])
    expect(provisioning).not.toContain('onboarding-back')
  })

  it('describes discovery without promising login or model validation', () => {
    const markup = renderOnboarding(snapshot('runtime'), 'checking')
    expect(markup).toContain('查找安装入口')
    expect(markup).toContain('确认智能体身份')
    expect(markup).toContain('读取运行配置')
    expect(markup).not.toContain('检查登录与版本')
    expect(markup).not.toContain('读取模型目录')
    expect(markup).not.toContain('跳过')
  })

  it('shows the deferred Runtime page when a completed scan has no usable Runtime', () => {
    const markup = renderOnboarding(snapshot('runtime'), 'ready', emptyHealth())
    expect(markup).toContain('暂未找到可用的智能体')
    expect(markup).toContain('查看安装引导')
    expect(markup).toContain('重新扫描')
    expect(markup).toContain('稍后配置')
    expect(markup).toContain('Codex CLI')
    expect(markup).toContain('Claude Code')
    expect(markup).toContain('Antigravity')
    expect(markup).toContain('https://code.claude.com/docs/en/setup')
    expect(markup).not.toContain('Cline')
    expect(markup).toContain('Command Code')
    expect(markup).not.toContain('onboarding-runtime-list')
    expect(markup).not.toContain('onboarding-model-panel')
  })

  it('keeps the normal Runtime selection when at least one Runtime can continue', () => {
    const installation = codexInstallation()
    const health = healthWithRuntime(readyAvailability(), qualifiedAdmission())
    const markup = renderOnboarding(snapshot('runtime'), 'ready', health, [installation])
    expect(markup).toContain('onboarding-runtime-list')
    expect(markup).toContain('onboarding-model-panel')
    expect(markup).not.toContain('暂未找到可用的智能体')
    expect(markup).not.toContain('Cursor Agent')
    expect(markup).not.toContain('Cline')
    expect(markup).toContain('Command Code')
    expect(onboardingHasUsableRuntime('ready', health, [installation])).toBe(true)
    expect(onboardingHasUsableRuntime('error', health, [installation])).toBe(false)
    expect(onboardingHasUsableRuntime('ready', emptyHealth(), [])).toBe(false)
  })

  it.each(['ready', 'light_ready'] as const)('keeps incomplete qualification detail visible for a %s Runtime', (status) => {
    for (const runtimeKind of ['codex-cli', 'command-code-cli'] as const) {
      for (const platform of ['macos-arm64', 'macos-x64', 'windows-x64', 'linux-x64'] as const) {
        const admission = { ...previewAdmission(), runtimeKind, platform }
        const availability = { ...readyAvailability(), runtimeKind, status }
        const health = { ...healthWithRuntime(availability, admission), hostPlatform: platform }
        const installation = { ...codexInstallation(), adapterKind: runtimeKind, memberRuntimeDefaults: {
          adapterKind: runtimeKind, model: { mode: 'runtime_default' as const },
          permissions: { adapterKind: runtimeKind, schemaVersion: 1, values: {} }
        } }
        const markup = renderOnboarding(snapshot('runtime'), 'ready', health, [installation])
        expect(onboardingHasUsableRuntime('ready', health, [installation])).toBe(true)
        expect(onboardingRuntimeCanContinue('ready', onboardingRuntimeSelectionFor(runtimeKind, [installation]), availability, installation, admission)).toBe(true)
        expect(markup).toContain('<small>当前平台已开放使用，完整的平台资格验证记录尚未齐备。')
        expect(markup).not.toMatch(/测试|试运行|实验性/)
      }
    }
  })

  it('keeps selectable and experimental alternatives outside the collapsed runtime list', () => {
    const health = healthWithRuntime(readyAvailability(), qualifiedAdmission())
    health.runtimeAvailability.push({ ...readyAvailability(), runtimeKind: 'qwen-code' })
    health.runtimePlatformAdmission.push(
      { ...qualifiedAdmission(), runtimeKind: 'qwen-code' },
      { ...previewAdmission(), runtimeKind: 'kimi-code-cli' }
    )
    const markup = renderOnboarding(snapshot('runtime'), 'ready', health, [codexInstallation()])
    const [visible, collapsed] = markup.split('<details class="onboarding-other-runtimes">')
    expect(visible).toContain('GitHub Copilot')
    expect(visible).toContain('Qwen Code')
    expect(visible).toContain('Kimi Code')
    expect(collapsed).toContain('Pi Coding Agent')
    expect(collapsed).toContain('Antigravity')
    expect(collapsed.indexOf('Pi Coding Agent')).toBeGreaterThan(collapsed.indexOf('Antigravity'))
    expect(collapsed.split('</details>')[0]).not.toContain('aria-disabled="false"')
  })

  it('keeps a failed scan distinct from a completed scan even with stale usable health', () => {
    const markup = renderOnboarding(snapshot('runtime'), 'error',
      healthWithRuntime(readyAvailability(), qualifiedAdmission()), [codexInstallation()])
    expect(markup).toContain('这次扫描未完成')
    expect(markup).toContain('重新扫描')
    expect(markup).toContain('稍后配置')
    expect(markup).not.toContain('暂未找到可用的智能体')
    expect(markup).not.toContain('onboarding-model-panel')
  })

  it('continues only with a usable Runtime, a model, and matching adapter defaults', () => {
    const installation = codexInstallation()
    const selection = onboardingRuntimeSelectionFor('codex-cli', [installation])
    expect(selection).toEqual({ adapterKind: 'codex-cli', model: { mode: 'runtime_default' } })
    expect(onboardingRuntimeCanContinue('ready', selection, readyAvailability(), installation)).toBe(true)
    expect(onboardingRuntimeCanContinue('checking', selection, readyAvailability(), installation)).toBe(false)
    expect(onboardingRuntimeCanContinue('ready', { ...selection, model: null }, readyAvailability(), installation)).toBe(false)
    expect(onboardingRuntimeCanContinue('ready', {
      adapterKind: 'codex-cli',
      model: { mode: 'explicit', modelId: 'missing-model', options: {} }
    }, readyAvailability(), installation)).toBe(true)
    expect(onboardingRuntimeCanContinue('ready', selection, readyAvailability(), {
      ...installation,
      installationClass: 'custom'
    })).toBe(false)
    expect(onboardingRuntimeCanContinue(
      'ready',
      selection,
      readyAvailability(),
      installation,
      windowsNotQualifiedAdmission()
    )).toBe(false)
    expect(onboardingRuntimeCanContinue(
      'ready',
      selection,
      readyAvailability(),
      installation,
      previewAdmission()
    )).toBe(true)
    expect(onboardingRuntimeCanContinue('ready', selection, {
      ...readyAvailability(),
      status: 'installed_unverified'
    }, installation)).toBe(true)
  })

  it('reports a complete selection only for the chosen usable Runtime', () => {
    const installation = codexInstallation()
    const health = healthWithRuntime(readyAvailability(), qualifiedAdmission())
    const selection = onboardingRuntimeSelectionFor('codex-cli', [installation])
    expect(onboardingRuntimeSelectionReady('ready', selection, health, [installation])).toBe(true)
    expect(onboardingRuntimeSelectionReady('ready', null, health, [installation])).toBe(false)
    expect(onboardingRuntimeSelectionReady('ready', { ...selection, model: null }, health, [installation])).toBe(false)
    expect(onboardingRuntimeSelectionReady('checking', selection, health, [installation])).toBe(false)
    expect(onboardingRuntimeSelectionReady('ready', selection, emptyHealth(), [installation])).toBe(false)
    expect(onboardingRuntimeSelectionReady(
      'ready',
      { adapterKind: 'cursor-agent', model: { mode: 'runtime_default' } },
      health,
      [installation]
    )).toBe(false)
  })
})

function windowsNotQualifiedAdmission(): RuntimePlatformAdmission {
  return {
    runtimeKind: 'codex-cli',
    platform: 'windows-x64',
    status: 'not_qualified',
    reasonCode: 'runtime_platform.qualification_evidence_missing',
    evidenceRevision: null
  }
}

function previewAdmission(): RuntimePlatformAdmission {
  return {
    runtimeKind: 'codex-cli',
    platform: 'macos-arm64',
    status: 'preview',
    reasonCode: 'runtime_platform.qualification_evidence_missing',
    evidenceRevision: null
  }
}

function provisioningOperation(): NonNullable<InProgress['provisioning']> {
  return {
    interfaceLanguage: 'zh-CN',
    memberCommandId: '018f1c00-0000-7000-8000-000000000001',
    runtimeCommandId: '018f1c00-0000-7000-8000-000000000002',
    campCommandId: '018f1c00-0000-7000-8000-000000000003',
    runtimePermissions: { adapterKind: 'codex-cli', schemaVersion: 1, values: {} },
    memberAgentId: 'agent_1',
    memberVersionBeforeRuntime: 1,
    memberVersionAfterRuntime: null,
    runtimeCopies: null,
    quickChatThreadId: null
  }
}

function renderOnboarding(
  value: InProgress,
  runtimePhase: 'idle' | 'discovering' | 'checking' | 'models' | 'ready' | 'error' = 'idle',
  health: HealthStatus | null = null,
  installations: AdapterInstallation[] = []
): string {
  return renderToStaticMarkup(createElement(OnboardingFlow, {
    snapshot: value,
    appearance: {
      ...DEFAULT_APPEARANCE,
      preference: 'system',
      resolvedTheme: 'day'
    },
    health,
    installations,
    runtimePhase,
    busy: false,
    error: null,
    onLanguageChange: () => undefined,
    onThemeChange: () => undefined,
    onShowWelcome: () => undefined,
    onCompleteWelcome: () => undefined,
    onRefreshRuntime: () => undefined,
    onOpenModelCatalog: async (): Promise<RuntimeModelCatalogView> => ({
      runtimeKind: 'codex-cli',
      cache: {
        status: 'unavailable',
        observedAt: null,
        revalidateAfter: null,
        expiresAt: null
      },
      models: [],
      refreshStatus: 'failed',
      diagnosticCode: null
    }),
    onRuntimeSelectionChange: () => undefined,
    onComplete: () => undefined
  }))
}

function snapshot(step: InProgress['step']): InProgress {
  return {
    schemaVersion: 4,
    status: 'in_progress',
    step,
    selectedMemberRole: null,
    runtimeSelection: null,
    provisioning: null
  }
}

function emptyHealth(): HealthStatus {
  return healthWithRuntime(null, null)
}

function healthWithRuntime(
  availability: ProductRuntimeAvailability | null,
  admission: RuntimePlatformAdmission | null
): HealthStatus {
  return {
    core: { ok: true, version: 'test', dataDir: '/tmp/rovai' },
    database: { ok: true, path: '/tmp/rovai/rovai.sqlite' },
    git: { installed: false, version: null },
    hostPlatform: 'macos-arm64',
    runtimeCatalog: [],
    runtimePlatformAdmission: admission ? [admission] : [],
    runtimeAvailability: availability ? [availability] : [],
    searchEnvironment: {
      generation: 1,
      createdAt: '2026-08-23T00:00:00.000Z',
      pathEntryCount: 0,
      shell: {
        status: 'captured',
        interactive: true,
        shellName: 'zsh',
        entryCount: 0,
        elapsedMillis: 0
      }
    }
  }
}

function qualifiedAdmission(): RuntimePlatformAdmission {
  return {
    runtimeKind: 'codex-cli',
    platform: 'macos-arm64',
    status: 'qualified',
    reasonCode: null,
    evidenceRevision: 'test'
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
      permissions: { adapterKind: 'codex-cli', schemaVersion: 1, values: {} }
    },
    lastProbeAttempt: null,
    relocationHistory: [],
    createdAt: '2026-08-17T00:00:00.000Z',
    updatedAt: '2026-08-17T00:00:00.000Z'
  }
}

function readyAvailability(): ProductRuntimeAvailability {
  return {
    runtimeKind: 'codex-cli',
    status: 'ready',
    checking: false,
    discovery: {
      runtimeKind: 'codex-cli',
      discoveryStatus: 'found',
      executablePath: '/usr/local/bin/codex',
      source: 'inherited_path',
      reportedVersion: '1.0.0',
      executableFingerprint: 'fingerprint',
      searchPathSource: 'inherited_path',
      entrypointKind: 'native_executable',
      candidateExtension: 'native',
      resolvedNativeTarget: false,
      versionProbeSucceeded: true,
      searchGeneration: 1,
      observedAt: '2026-08-17T00:00:00.000Z',
      diagnosticCode: null
    },
    installationId: 'managed-codex',
    reportedVersion: '1.0.0',
    diagnosticCode: null,
    failure: null
  }
}
