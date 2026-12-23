import { describe, expect, it } from 'vitest'
import type { AdapterInstallation, AdapterKind } from '@contracts'
import { runtimeEditorInstallation, runtimeModelSelectionAvailable } from './runtime-installation-selection'

describe('runtime selection for onboarding', () => {
  const managed = runtimeInstallation('codex-cli')
  it('selects the managed installation for the requested runtime', () => {
    expect(runtimeEditorInstallation([managed], 'codex-cli')).toBe(managed)
    expect(runtimeEditorInstallation([managed], 'pi')).toBeNull()
  })
  it('accepts runtime defaults and explicit models only when defaults exist', () => {
    expect(runtimeModelSelectionAvailable(managed, {mode: 'runtime_default'})).toBe(true)
    expect(runtimeModelSelectionAvailable(managed, {mode: 'explicit', modelId: 'runtime/model', options: {}})).toBe(true)
    expect(runtimeModelSelectionAvailable(null, {mode: 'runtime_default'})).toBe(false)
  })
})

function runtimeInstallation(kind: AdapterKind): AdapterInstallation {
  return {
    id: `managed-${kind}`,
    adapterKind: kind,
    executablePath: `/private/${kind}`,
    commandName: kind,
    installationClass: 'managed_default',
    source: 'inherited_path',
    authScope: 'default',
    enabled: true,
    generation: 1,
    pathState: 'valid',
    version: 1,
    referencedProfileCount: 0,
    snapshot: {
      reportedVersion: 'test',
      executableFingerprint: 'sha256:test',
      authenticationStatus: 'authenticated',
      probeStatus: 'ready',
      permissionSchemaVersion: 1,
      permissionSchemaDigest: 'sha256:permissions',
      capabilities: [],
      protocols: [],
      models: [{
        id: 'runtime/model',
        displayName: 'Runtime Model',
        isDefault: true,
        hidden: false,
        deprecated: false,
        options: kind === 'kiro-cli' || kind === 'antigravity-app'
          ? []
          : [{
              key: kind === 'claude-code-cli' ? 'effort' : 'reasoning_effort',
              label: 'Effort',
              valueType: 'enum',
              values: [{ value: 'high', label: 'High' }],
              defaultValue: 'high',
              scope: 'run'
            }]
      }],
      permissionOptions: [],
      observedAt: '2026-07-31T00:00:00Z',
      lastAttemptedAt: '2026-07-31T00:00:00Z',
      lastSuccessfulProbeAt: '2026-07-31T00:00:00Z',
      staleAt: null,
      lastError: null,
      nativeSessionCompatibilityKey: null
    },
    modelCatalog: {
      status: 'fresh',
      observedAt: '2026-07-31T00:00:00Z',
      revalidateAfter: '2026-07-31T00:01:00Z',
      expiresAt: '2026-08-01T00:00:00Z'
    },
    memberRuntimeDefaults: {
      adapterKind: kind,
      model: { mode: 'runtime_default' },
      permissions: {
        adapterKind: kind,
        schemaVersion: 1,
        values: {}
      }
    },
    lastProbeAttempt: null,
    relocationHistory: [],
    createdAt: '2026-07-31T00:00:00Z',
    updatedAt: '2026-07-31T00:00:00Z'
  }
}
