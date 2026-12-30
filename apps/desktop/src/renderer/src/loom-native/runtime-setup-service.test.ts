import { describe, expect, it, vi } from 'vitest'
import type {
  AdapterCapabilitySnapshot,
  AdapterInstallation,
  AdapterProbeAttempt,
  ProductRuntimeAvailability,
  RuntimeDiscoveryObservation,
  RuntimeFailureView,
  RuntimeStatus
} from '@contracts'
import {
  createRuntimeSetupPort,
  ensureProductRuntime,
  openRuntimeModelCatalog,
  probeProductRuntime,
  PRODUCT_RUNTIME_KINDS,
  readRuntimeSetup,
  rescanRuntimeDiscovery,
  RuntimeSetupError,
  type RuntimeSetupRpc
} from './runtime-setup-service'

/** 全部为合成值：没有真实路径、真实账号或真实版本号。 */
const NOW = '2026-11-13T00:00:00.000Z'

function rpc(request: ReturnType<typeof vi.fn>): RuntimeSetupRpc {
  return { request } as unknown as RuntimeSetupRpc
}

function discovery(over: Partial<RuntimeDiscoveryObservation> = {}): RuntimeDiscoveryObservation {
  return {
    runtimeKind: 'codex-cli',
    discoveryStatus: 'found',
    executablePath: '/synthetic/bin/codex',
    source: 'inherited_path',
    reportedVersion: 'synthetic-1.0.0',
    executableFingerprint: 'sha256:synthetic',
    searchPathSource: 'inherited_path',
    entrypointKind: 'native_executable',
    candidateExtension: 'native',
    resolvedNativeTarget: true,
    versionProbeSucceeded: null,
    searchGeneration: 3,
    observedAt: NOW,
    diagnosticCode: null,
    ...over
  }
}

function availability(over: Partial<ProductRuntimeAvailability> = {}): ProductRuntimeAvailability {
  return {
    runtimeKind: 'codex-cli',
    status: 'found_uninspected',
    checking: false,
    discovery: discovery(),
    installationId: 'installation-synthetic',
    reportedVersion: 'synthetic-1.0.0',
    diagnosticCode: null,
    failure: null,
    ...over
  }
}

function installation(over: Partial<AdapterInstallation> = {}): AdapterInstallation {
  return {
    id: 'installation-synthetic',
    adapterKind: 'codex-cli',
    executablePath: '/synthetic/bin/codex',
    commandName: 'codex',
    installationClass: 'managed_default',
    source: 'inherited_path',
    authScope: 'synthetic-scope',
    enabled: true,
    generation: 1,
    pathState: 'valid',
    version: 1,
    referencedProfileCount: 0,
    snapshot: null,
    modelCatalog: { status: 'unavailable', observedAt: null, revalidateAfter: null, expiresAt: null },
    memberRuntimeDefaults: {
      adapterKind: 'codex-cli',
      model: { mode: 'runtime_default' },
      permissions: { adapterKind: 'codex-cli', schemaVersion: 1, values: {} }
    },
    lastProbeAttempt: null,
    relocationHistory: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...over
  }
}

function snapshot(over: Partial<AdapterCapabilitySnapshot> = {}): AdapterCapabilitySnapshot {
  return {
    reportedVersion: 'saved-0.0.1',
    executableFingerprint: 'sha256:synthetic',
    authenticationStatus: 'saved_status',
    probeStatus: 'ready',
    permissionSchemaVersion: 1,
    permissionSchemaDigest: 'sha256:schema',
    capabilities: [],
    protocols: [],
    models: [],
    permissionOptions: [],
    observedAt: NOW,
    lastAttemptedAt: '2026-11-12T00:00:00.000Z',
    lastSuccessfulProbeAt: '2026-11-12T00:00:00.000Z',
    staleAt: null,
    lastError: null,
    nativeSessionCompatibilityKey: null,
    ...over
  }
}

function probeAttempt(over: Partial<AdapterProbeAttempt> = {}): AdapterProbeAttempt {
  return {
    id: 'attempt-synthetic',
    installationId: 'installation-synthetic',
    status: 'failed',
    failureClass: 'transient',
    diagnosticCode: 'attempt_diag',
    candidatePath: '/synthetic/bin/codex',
    executableFingerprint: 'sha256:synthetic',
    attemptedAt: '2026-11-11T00:00:00.000Z',
    retryAfter: null,
    failure: failure(),
    ...over
  }
}

function failure(over: Partial<RuntimeFailureView> = {}): RuntimeFailureView {
  return {
    runtimeKind: 'codex-cli',
    origin: 'runtime',
    phase: 'execution',
    code: 'synthetic_failure',
    summary: 'synthetic summary',
    detail: null,
    retryable: true,
    ...over
  }
}

/** 旧 Core 的 availability 行可能连 failure 键都没有。 */
function legacyAvailability(input: ProductRuntimeAvailability): ProductRuntimeAvailability {
  const copy: Partial<ProductRuntimeAvailability> = { ...input }
  delete copy.failure
  delete copy.lastAttemptedAt
  delete copy.lastSuccessfulProbeAt
  return copy as ProductRuntimeAvailability
}

type RuntimeStatusForTest = Partial<RuntimeStatus> & {
  runtimeDeploymentSelection?: Partial<Record<string, boolean>>
}

function status(over: RuntimeStatusForTest = {}): RuntimeStatus {
  return {
    hostPlatform: 'windows-x64',
    runtimeCatalog: [{ runtimeKind: 'codex-cli', displayName: 'Codex', commandName: 'codex' }],
    runtimePlatformAdmission: PRODUCT_RUNTIME_KINDS.map((runtimeKind) => ({
      runtimeKind,
      platform: 'windows-x64',
      status: 'qualified',
      reasonCode: null,
      evidenceRevision: null
    })),
    runtimeAvailability: [availability()],
    searchEnvironment: {
      generation: 3,
      createdAt: NOW,
      pathEntryCount: 4,
      shell: {
        status: 'captured',
        interactive: true,
        shellName: 'synthetic-shell',
        entryCount: 4,
        elapsedMillis: 12
      }
    },
    ...over
  }
}

/** 默认读取器：只在被测方法调用时回值，避免因调用顺序不同而错配。 */
function reader(overrides: {
  status?: unknown
  installations?: unknown
} = {}): ReturnType<typeof vi.fn> {
  return vi.fn(async (method: string) => {
    if (method === 'runtime.status.get') return Object.prototype.hasOwnProperty.call(overrides, 'status') ? overrides.status : status()
    if (method === 'runtime.installations.list') return Object.prototype.hasOwnProperty.call(overrides, 'installations') ? overrides.installations : [installation()]
    throw new Error(`unexpected method ${method}`)
  })
}

function cardOf(cards: Awaited<ReturnType<typeof readRuntimeSetup>>, runtimeKind: string): unknown {
  if (cards.status !== 'ready') throw new Error('expected ready')
  return cards.cards.find((card) => card.runtimeKind === runtimeKind)
}

describe('readRuntimeSetup', () => {
  it('reads only status and installations, never a probe or a scan', async () => {
    const request = reader()
    const read = await readRuntimeSetup(rpc(request))
    expect(read.status).toBe('ready')
    expect(request.mock.calls.map((call) => call[0]).sort()).toEqual([
      'runtime.installations.list',
      'runtime.status.get'
    ])
    for (const forbidden of ['runtime.product.check', 'runtime.product.ensure', 'runtime.discovery.rescan', 'runtime.modelCatalog.open']) {
      expect(request.mock.calls.map((call) => call[0])).not.toContain(forbidden)
    }
  })

  it('returns one card per product runtime in the fixed order', async () => {
    const read = await readRuntimeSetup(rpc(reader()))
    if (read.status !== 'ready') throw new Error('expected ready')
    expect(read.cards.map((card) => card.runtimeKind)).toEqual([...PRODUCT_RUNTIME_KINDS])
    expect(read.platform).toBe('windows-x64')
    // Pi leads the fixed order because it is the built-in primary assistant's brain.
    expect(read.cards[0].displayName).toBe('Pi')
  })

  it('does not go green from a found path, an enabled install and defaults', async () => {
    const read = await readRuntimeSetup(rpc(reader()))
    const card = cardOf(read, 'codex-cli') as {
      setupState: string
      configured: boolean
      installation: { configured: boolean }
      authentication: { verified: boolean }
      versionSupport: string
      discovery: { executablePath: string | null }
      runEvidence: { available: boolean }
    }
    expect(card.discovery.executablePath).toBe('/synthetic/bin/codex')
    expect(card.installation.configured).toBe(true)
    expect(card.setupState).toBe('found_unverified')
    expect(card.setupState).not.toBe('verified')
    expect(card.authentication.verified).toBe(false)
    expect(card.versionSupport).toBe('unverified')
    // 本服务不读运行证据，也不编造。
    expect(card.runEvidence).toEqual({ available: false, reason: 'not_read_by_this_service' })
  })

  it('reads deploymentSelected from runtimeDeploymentSelection even without an availability row', async () => {
    const read = await readRuntimeSetup(rpc(reader({
      status: status({
        runtimeDeploymentSelection: { 'codex-cli': true },
        runtimeAvailability: []
      })
    })))
    const card = cardOf(read, 'codex-cli') as { deploymentSelected: boolean, setupState: string }
    // 旧逻辑只看 availability 行，会把「已选择但当前不可见」误判成未选择。
    expect(card.deploymentSelected).toBe(true)
    expect(card.setupState).toBe('unknown')
  })

  it('keeps deploymentSelected false from the new field even when an availability row exists', async () => {
    const read = await readRuntimeSetup(rpc(reader({
      status: status({
        runtimeDeploymentSelection: { 'codex-cli': false },
        runtimeAvailability: [availability({ status: 'missing' })]
      })
    })))
    const card = cardOf(read, 'codex-cli') as { deploymentSelected: boolean, setupState: string }
    expect(card.deploymentSelected).toBe(false)
    expect(card.setupState).toBe('missing')
  })

  it('reads all four deployment selections independently', async () => {
    const read = await readRuntimeSetup(rpc(reader({
      status: status({
        runtimeDeploymentSelection: {
          'claude-code-cli': false,
          'codex-cli': true,
          'deepseek-harness': false,
          pi: true
        },
        runtimeAvailability: []
      })
    })))
    if (read.status !== 'ready') throw new Error('expected ready')
    expect(read.cards.map((card) => [card.runtimeKind, card.deploymentSelected])).toEqual([
      ['pi', true],
      ['claude-code-cli', false],
      ['codex-cli', true],
      ['deepseek-harness', false]
    ])
  })

  it('falls back to the availability row only when an old Core omits runtimeDeploymentSelection', async () => {
    const selected = await readRuntimeSetup(rpc(reader({
      status: status({ runtimeAvailability: [availability({ status: 'missing' })] })
    })))
    const selectedCard = cardOf(selected, 'codex-cli') as { deploymentSelected: boolean, setupState: string }
    expect(selectedCard.deploymentSelected).toBe(true)
    expect(selectedCard.setupState).toBe('missing')

    const unselected = await readRuntimeSetup(rpc(reader({
      status: status({ runtimeAvailability: [] })
    })))
    const unselectedCard = cardOf(unselected, 'codex-cli') as { deploymentSelected: boolean, setupState: string }
    expect(unselectedCard.deploymentSelected).toBe(false)
    // 没有 availability 行不能被猜成「未安装」：状态仍是 unknown。
    expect(unselectedCard.setupState).toBe('unknown')
  })

  it('rejects a malformed deployment selection instead of falling back or guessing', async () => {
    const read = await readRuntimeSetup(rpc(reader({
      status: { ...status(), runtimeDeploymentSelection: 'pi' }
    })))
    expect(read).toEqual({
      status: 'error',
      code: 'local.runtime_status_schema_unsupported',
      message: expect.any(String)
    })
  })

  it('reports a check in flight as pending rather than a result', async () => {
    const read = await readRuntimeSetup(rpc(reader({
      status: status({ runtimeAvailability: [availability({ status: 'checking', checking: true })] })
    })))
    const card = cardOf(read, 'codex-cli') as { setupState: string, check: { progress: { kind: string } } }
    expect(card.setupState).toBe('check_pending')
    expect(card.check.progress).toEqual({ kind: 'pending', checking: true })
  })

  it('is verified only from a ready availability with a real probe attempt', async () => {
    const read = await readRuntimeSetup(rpc(reader({
      status: status({ runtimeAvailability: [availability({ status: 'ready', checking: false })] }),
      installations: [installation({
        modelCatalog: { status: 'fresh', observedAt: NOW, revalidateAfter: NOW, expiresAt: NOW },
        lastProbeAttempt: {
          id: 'attempt-synthetic',
          installationId: 'installation-synthetic',
          status: 'ready',
          failureClass: 'none',
          diagnosticCode: null,
          candidatePath: '/synthetic/bin/codex',
          executableFingerprint: 'sha256:synthetic',
          attemptedAt: NOW,
          retryAfter: null,
          failure: null
        }
      })]
    })))
    const card = cardOf(read, 'codex-cli') as {
      setupState: string
      versionSupport: string
      authentication: { verified: boolean }
      check: { progress: { kind: string }, lastSuccessfulProbeAt: string | null }
      modelCatalog: { cacheStatus: string }
    }
    expect(card.setupState).toBe('verified')
    expect(card.versionSupport).toBe('supported')
    expect(card.authentication.verified).toBe(true)
    expect(card.check.progress).toEqual({
      kind: 'attempted',
      status: 'ready',
      failureClass: 'none',
      diagnosticCode: null,
      attemptedAt: NOW
    })
    expect(card.check.lastSuccessfulProbeAt).toBe(NOW)
    expect(card.modelCatalog.cacheStatus).toBe('fresh')
  })

  it('surfaces authentication as its own fact, not as "not installed"', async () => {
    const read = await readRuntimeSetup(rpc(reader({
      status: status({
        runtimeAvailability: [availability({
          status: 'authentication_required',
          failure: {
            runtimeKind: 'codex-cli',
            origin: 'runtime',
            phase: 'authentication',
            code: 'synthetic_auth',
            summary: 'synthetic summary',
            detail: null,
            retryable: true
          }
        })]
      })
    })))
    const card = cardOf(read, 'codex-cli') as {
      setupState: string
      authentication: { required: boolean, verified: boolean }
      check: { failure: unknown }
    }
    expect(card.setupState).toBe('authentication_required')
    expect(card.authentication).toEqual({ required: true, verified: false, status: null })
    expect(card.check.failure).not.toBeNull()
  })

  it('reports an unknown Core status as a schema error, never as green or missing', async () => {
    const read = await readRuntimeSetup(rpc(reader({
      status: status({
        runtimeAvailability: [{ ...availability(), status: 'quantum_ready' } as unknown as ProductRuntimeAvailability]
      })
    })))
    expect(read).toEqual({
      status: 'error',
      code: 'local.runtime_status_schema_unsupported',
      message: expect.any(String)
    })
    expect(read).not.toHaveProperty('cards')
  })

  it('reports an unreadable status or installation list as an error, never as four missing cards', async () => {
    expect(await readRuntimeSetup(rpc(reader({ status: null })))).toMatchObject({
      status: 'error',
      code: 'local.runtime_status_unreadable'
    })
    expect(await readRuntimeSetup(rpc(reader({ installations: null })))).toMatchObject({
      status: 'error',
      code: 'local.runtime_installations_unreadable'
    })
  })

  it('keeps an unavailable-by-admission card out of green on any platform', async () => {
    const read = await readRuntimeSetup(rpc(reader({
      status: status({
        runtimeAvailability: [availability({ status: 'ready', checking: false })],
        runtimePlatformAdmission: PRODUCT_RUNTIME_KINDS.map((runtimeKind) => ({
          runtimeKind,
          platform: 'windows-x64',
          status: runtimeKind === 'codex-cli' ? 'not_qualified' : 'qualified',
          reasonCode: 'runtime_platform.qualification_evidence_missing',
          evidenceRevision: null
        }))
      })
    })))
    const card = cardOf(read, 'codex-cli') as { setupState: string, platformAdmission: { status: string } }
    expect(card.platformAdmission.status).toBe('not_qualified')
    expect(card.setupState).toBe('platform_unsupported')
  })

  // LOOM 自有决定（Claude 禁用，2026-11-18）：产品策略禁用的准入不能因为本机
  // `ready` 就变成 verified；它有自己的「已禁用」状态。
  it('keeps a policy-disabled admission out of every usable state', async () => {
    const read = await readRuntimeSetup(rpc(reader({
      status: status({
        runtimeAvailability: [availability({ runtimeKind: 'claude-code-cli', status: 'ready' })],
        runtimePlatformAdmission: PRODUCT_RUNTIME_KINDS.map((runtimeKind) => ({
          runtimeKind,
          platform: 'windows-x64',
          status: runtimeKind === 'claude-code-cli' ? 'disabled' : 'qualified',
          reasonCode: runtimeKind === 'claude-code-cli'
            ? 'runtime_platform.upstream_unsupported'
            : null,
          evidenceRevision: null
        }))
      })
    })))
    const card = cardOf(read, 'claude-code-cli') as { setupState: string, platformAdmission: { status: string } }
    expect(card.platformAdmission.status).toBe('disabled')
    expect(card.setupState).toBe('policy_disabled')
  })

  it('keeps policy/platform refusal from erasing a deployment selection', async () => {
    const read = await readRuntimeSetup(rpc(reader({
      status: status({
        runtimeDeploymentSelection: { 'claude-code-cli': true, 'codex-cli': true },
        runtimeAvailability: [],
        runtimePlatformAdmission: PRODUCT_RUNTIME_KINDS.map((runtimeKind) => ({
          runtimeKind,
          platform: 'windows-x64',
          status: runtimeKind === 'claude-code-cli'
            ? 'disabled'
            : runtimeKind === 'codex-cli' ? 'not_qualified' : 'qualified',
          reasonCode: null,
          evidenceRevision: null
        }))
      })
    })))
    const claude = cardOf(read, 'claude-code-cli') as { deploymentSelected: boolean, setupState: string }
    const codex = cardOf(read, 'codex-cli') as { deploymentSelected: boolean, setupState: string }
    // 选择与准入是两件事：策略/平台拒绝不会把部署选择改回 false。
    expect(claude.deploymentSelected).toBe(true)
    expect(claude.setupState).toBe('policy_disabled')
    expect(codex.deploymentSelected).toBe(true)
    expect(codex.setupState).toBe('platform_unsupported')
  })

  it('honours explicit null reportedVersion/failure/lastAttemptedAt instead of stale discovery or snapshot', async () => {
    const read = await readRuntimeSetup(rpc(reader({
      status: status({
        runtimeAvailability: [availability({
          status: 'found_uninspected',
          checking: false,
          reportedVersion: null,
          failure: null,
          lastAttemptedAt: null,
          lastSuccessfulProbeAt: null,
          discovery: discovery({ reportedVersion: 'stale-discovery-0.1.0' })
        })]
      }),
      installations: [installation({
        snapshot: snapshot({ reportedVersion: 'stale-snapshot-0.0.1', lastAttemptedAt: '2026-11-10T00:00:00.000Z' }),
        lastProbeAttempt: probeAttempt({
          status: 'failed',
          failureClass: 'authentication_required',
          failure: failure({ phase: 'authentication', code: 'stale_auth_failure' })
        })
      })]
    })))
    const card = cardOf(read, 'codex-cli') as {
      reportedVersion: string | null
      check: {
        progress: { kind: string }
        lastAttemptedAt: string | null
        lastSuccessfulProbeAt: string | null
        failure: RuntimeFailureView | null
      }
      authentication: { required: boolean, verified: boolean }
      setupState: string
    }
    expect(card.reportedVersion).toBeNull()
    expect(card.check.failure).toBeNull()
    expect(card.check.lastAttemptedAt).toBeNull()
    expect(card.check.lastSuccessfulProbeAt).toBeNull()
    expect(card.check.progress).toEqual({ kind: 'pending', checking: false })
    expect(card.authentication.required).toBe(false)
    expect(card.authentication.verified).toBe(false)
    expect(card.setupState).toBe('found_unverified')
  })

  it('keeps valid legacy failures but drops one superseded by a later same-fingerprint success', async () => {
    const legacy = legacyAvailability(availability({
      status: 'found_uninspected',
      diagnosticCode: 'legacy_diag',
      discovery: discovery({ diagnosticCode: null })
    }))
    const kept = await readRuntimeSetup(rpc(reader({
      status: status({ runtimeAvailability: [legacy] }),
      installations: [installation({ lastProbeAttempt: probeAttempt() })]
    })))
    const keptCard = cardOf(kept, 'codex-cli') as {
      check: {
        progress: { kind: string, status?: string, attemptedAt?: string }
        lastAttemptedAt: string | null
        failure: RuntimeFailureView | null
      }
      versionSupport: string
    }
    expect(keptCard.check.failure?.code).toBe('synthetic_failure')
    expect(keptCard.check.progress).toMatchObject({ kind: 'attempted', status: 'failed', attemptedAt: '2026-11-11T00:00:00.000Z' })
    expect(keptCard.check.lastAttemptedAt).toBe('2026-11-11T00:00:00.000Z')
    expect(keptCard.versionSupport).toBe('unverified')

    const superseded = await readRuntimeSetup(rpc(reader({
      status: status({ runtimeAvailability: [legacy] }),
      installations: [installation({
        snapshot: snapshot({ lastAttemptedAt: '2026-11-13T01:00:00.000Z', lastSuccessfulProbeAt: '2026-11-13T01:00:00.000Z' }),
        lastProbeAttempt: probeAttempt({
          failureClass: 'authentication_required',
          failure: failure({ phase: 'authentication', code: 'old_auth' })
        })
      })]
    })))
    const supersededCard = cardOf(superseded, 'codex-cli') as {
      check: { progress: unknown, lastAttemptedAt: string | null, failure: RuntimeFailureView | null }
      authentication: { required: boolean, verified: boolean }
      versionSupport: string
    }
    expect(supersededCard.check.failure).toBeNull()
    expect(supersededCard.check.progress).toEqual({ kind: 'pending', checking: false })
    expect(supersededCard.check.lastAttemptedAt).toBe('2026-11-13T01:00:00.000Z')
    expect(supersededCard.authentication).toEqual({ required: false, verified: false, status: 'saved_status' })
    expect(supersededCard.versionSupport).toBe('unverified')
  })

  it('keeps checking:true pending and never upgrades found/light_ready or saved results to verified', async () => {
    const inFlight = await readRuntimeSetup(rpc(reader({
      status: status({ runtimeAvailability: [availability({ status: 'found_uninspected', checking: true })] }),
      installations: [installation({
        snapshot: snapshot({ lastSuccessfulProbeAt: NOW }),
        lastProbeAttempt: probeAttempt({ status: 'ready', failureClass: 'none', failure: null, attemptedAt: NOW })
      })]
    })))
    const inFlightCard = cardOf(inFlight, 'codex-cli') as {
      setupState: string
      versionSupport: string
      authentication: { verified: boolean }
      check: { progress: unknown }
    }
    expect(inFlightCard.setupState).toBe('check_pending')
    expect(inFlightCard.check.progress).toEqual({ kind: 'pending', checking: true })
    expect(inFlightCard.authentication.verified).toBe(false)
    expect(inFlightCard.versionSupport).toBe('unverified')

    const readyButChecking = await readRuntimeSetup(rpc(reader({
      status: status({ runtimeAvailability: [availability({ status: 'ready', checking: true })] }),
      installations: [installation({ lastProbeAttempt: probeAttempt({ status: 'ready', failureClass: 'none', failure: null }) })]
    })))
    const readyCard = cardOf(readyButChecking, 'codex-cli') as {
      setupState: string
      authentication: { verified: boolean }
      versionSupport: string
    }
    expect(readyCard.setupState).toBe('check_pending')
    expect(readyCard.authentication.verified).toBe(false)
    expect(readyCard.versionSupport).toBe('unverified')

    const savedOnly = await readRuntimeSetup(rpc(reader({
      status: status({ runtimeAvailability: [availability({ status: 'light_ready', checking: false })] }),
      installations: [installation({
        snapshot: snapshot({ probeStatus: 'ready', lastSuccessfulProbeAt: NOW }),
        lastProbeAttempt: probeAttempt({ status: 'ready', failureClass: 'none', failure: null, attemptedAt: NOW })
      })]
    })))
    const savedCard = cardOf(savedOnly, 'codex-cli') as {
      setupState: string
      authentication: { verified: boolean }
      versionSupport: string
      check: { progress: unknown }
    }
    expect(savedCard.setupState).toBe('found_unverified')
    expect(savedCard.authentication.verified).toBe(false)
    expect(savedCard.versionSupport).toBe('unverified')
    expect(savedCard.check.progress).not.toMatchObject({ kind: 'attempted', status: 'ready' })
  })

  it('keeps platform, policy, disabled and missing ahead of a pending check and prevents verified', async () => {
    const missing = await readRuntimeSetup(rpc(reader({
      status: status({ runtimeAvailability: [availability({ status: 'missing', checking: true })] }),
      installations: []
    })))
    const missingCard = cardOf(missing, 'codex-cli') as { setupState: string, authentication: { verified: boolean } }
    expect(missingCard.setupState).toBe('missing')
    expect(missingCard.authentication.verified).toBe(false)

    const disabled = await readRuntimeSetup(rpc(reader({
      status: status({ runtimeAvailability: [availability({ status: 'disabled', checking: true })] })
    })))
    const disabledCard = cardOf(disabled, 'codex-cli') as { setupState: string, authentication: { verified: boolean } }
    expect(disabledCard.setupState).toBe('disabled')
    expect(disabledCard.authentication.verified).toBe(false)

    for (const admission of ['disabled', 'not_qualified'] as const) {
      const refused = await readRuntimeSetup(rpc(reader({
        status: status({
          runtimeAvailability: [availability({ status: 'ready', checking: false })],
          runtimePlatformAdmission: PRODUCT_RUNTIME_KINDS.map((runtimeKind) => ({
            runtimeKind,
            platform: 'windows-x64',
            status: runtimeKind === 'codex-cli' ? admission : 'qualified',
            reasonCode: null,
            evidenceRevision: null
          }))
        }),
        installations: [installation({
          lastProbeAttempt: probeAttempt({ status: 'ready', failureClass: 'none', failure: null })
        })]
      })))
      const refusedCard = cardOf(refused, 'codex-cli') as { setupState: string, authentication: { verified: boolean } }
      expect(refusedCard.setupState).toBe(admission === 'disabled' ? 'policy_disabled' : 'platform_unsupported')
      expect(refusedCard.authentication.verified).toBe(false)
    }
  })

  it('matches the availability installationId by id and kind instead of taking the first row of that kind', async () => {
    const custom = installation({
      id: 'installation-custom',
      commandName: 'custom-codex',
      pathState: 'path_missing',
      snapshot: snapshot({ reportedVersion: 'custom-9.9.9', lastSuccessfulProbeAt: NOW }),
      modelCatalog: { status: 'fresh', observedAt: NOW, revalidateAfter: NOW, expiresAt: NOW },
      lastProbeAttempt: probeAttempt({
        installationId: 'installation-custom',
        failureClass: 'authentication_required',
        failure: failure({ phase: 'authentication', code: 'custom_auth' })
      })
    })
    const current = installation({
      id: 'installation-current',
      commandName: 'current-codex',
      snapshot: snapshot({ reportedVersion: 'current-1.2.3' }),
      modelCatalog: { status: 'unavailable', observedAt: null, revalidateAfter: null, expiresAt: null },
      lastProbeAttempt: null
    })
    const read = await readRuntimeSetup(rpc(reader({
      status: status({
        runtimeAvailability: [availability({
          installationId: 'installation-current',
          reportedVersion: 'current-1.2.3',
          failure: null,
          lastAttemptedAt: null
        })]
      }),
      // custom 排在同种的第一条，不能把它的快照、配置或失败冒充当前引擎。
      installations: [custom, current]
    })))
    const card = cardOf(read, 'codex-cli') as {
      commandName: string | null
      reportedVersion: string | null
      check: { failure: unknown, lastAttemptedAt: string | null }
      authentication: { required: boolean }
      modelCatalog: { cacheStatus: string }
      installation: { installationId: string | null, pathState: string, configured: boolean }
      setupState: string
    }
    expect(card.commandName).toBe('current-codex')
    expect(card.reportedVersion).toBe('current-1.2.3')
    expect(card.check.failure).toBeNull()
    expect(card.check.lastAttemptedAt).toBeNull()
    expect(card.authentication.required).toBe(false)
    expect(card.modelCatalog.cacheStatus).toBe('unavailable')
    expect(card.installation).toMatchObject({ installationId: 'installation-current', pathState: 'valid' })
    expect(card.setupState).toBe('found_unverified')

    // 同 id、不同 kind 的条目也不能匹配。
    const wrongKind = await readRuntimeSetup(rpc(reader({
      status: status({
        runtimeAvailability: [availability({ installationId: 'installation-current' })]
      }),
      installations: [custom, installation({ ...current, id: 'installation-current', adapterKind: 'pi' })]
    })))
    const wrongKindCard = cardOf(wrongKind, 'codex-cli') as { commandName: string | null, installation: { installationId: string | null } }
    expect(wrongKindCard.commandName).toBeNull()
    expect(wrongKindCard.installation.installationId).toBe('installation-current')
  })

  it('does not borrow another installation for explicit null or empty installationId, but keeps the legacy absent-field fallback', async () => {
    const custom = installation({
      id: 'installation-custom',
      commandName: 'custom-codex',
      installationClass: 'custom',
      snapshot: snapshot({ reportedVersion: 'custom-9.9.9' }),
      lastProbeAttempt: probeAttempt({ installationId: 'installation-custom' })
    })
    for (const installationId of [null, ''] as const) {
      const read = await readRuntimeSetup(rpc(reader({
        status: status({ runtimeAvailability: [availability({ installationId, reportedVersion: null })] }),
        installations: [custom]
      })))
      const card = cardOf(read, 'codex-cli') as {
        commandName: string | null
        reportedVersion: string | null
        check: { failure: unknown, lastAttemptedAt: string | null }
        installation: { installationId: string | null, pathState: string, configured: boolean }
        setupState: string
      }
      expect(card.commandName).toBeNull()
      expect(card.reportedVersion).toBeNull()
      expect(card.check.failure).toBeNull()
      expect(card.check.lastAttemptedAt).toBeNull()
      expect(card.installation).toMatchObject({ installationId, pathState: 'unknown', configured: false })
      expect(card.setupState).toBe('found_unverified')
    }

    // 旧 Core 不带 installationId 字段：仍按引擎取第一条兼容。
    const legacy = { ...availability({ status: 'found_uninspected' }) }
    delete (legacy as Partial<ProductRuntimeAvailability>).installationId
    const legacyRead = await readRuntimeSetup(rpc(reader({
      status: status({ runtimeAvailability: [legacy, availability({ runtimeKind: 'pi' })] }),
      installations: [installation({ id: 'installation-legacy', adapterKind: 'codex-cli', commandName: 'legacy-codex' })]
    })))
    const legacyCard = cardOf(legacyRead, 'codex-cli') as {
      commandName: string | null
      installation: { installationId: string | null }
    }
    expect(legacyCard.commandName).toBe('legacy-codex')
    expect(legacyCard.installation.installationId).toBe('installation-legacy')
  })

  it('keeps a current Core failure and binds its time to the diagnostic attempt', async () => {
    const at = '2026-11-13T02:00:00.000Z'
    const read = await readRuntimeSetup(rpc(reader({
      status: status({
        runtimeAvailability: [availability({
          status: 'needs_attention',
          checking: false,
          failure: failure({ phase: 'authentication', code: 'current_auth_failure', retryable: false }),
          diagnosticCode: 'current_diag',
          lastAttemptedAt: at
        })]
      }),
      installations: [installation({ snapshot: snapshot({ lastSuccessfulProbeAt: '2026-11-12T00:00:00.000Z' }) })]
    })))
    const card = cardOf(read, 'codex-cli') as {
      setupState: string
      authentication: { required: boolean, verified: boolean }
      check: {
        progress: unknown
        failure: RuntimeFailureView | null
        lastAttemptedAt: string | null
        lastSuccessfulProbeAt: string | null
      }
    }
    expect(card.setupState).toBe('needs_attention')
    expect(card.check.failure?.code).toBe('current_auth_failure')
    expect(card.check.lastAttemptedAt).toBe(at)
    expect(card.check.lastSuccessfulProbeAt).toBe('2026-11-12T00:00:00.000Z')
    expect(card.check.progress).toEqual({
      kind: 'attempted',
      status: 'failed',
      failureClass: 'authentication_required',
      diagnosticCode: 'current_diag',
      attemptedAt: at
    })
    expect(card.authentication.required).toBe(true)
    expect(card.authentication.verified).toBe(false)
  })
})

describe('explicit runtime actions', () => {
  it('rescans with the existing payload and reports rejection, not success', async () => {
    const accepted = vi.fn().mockResolvedValue(undefined)
    expect(await rescanRuntimeDiscovery(rpc(accepted))).toEqual({ status: 'ok', value: { requested: true } })
    expect(accepted).toHaveBeenCalledWith('runtime.discovery.rescan', { interactiveShell: true })

    const refused = vi.fn().mockRejectedValue(new Error('scan unavailable'))
    expect(await rescanRuntimeDiscovery(rpc(refused))).toEqual({
      status: 'rejected',
      code: '',
      message: 'scan unavailable'
    })
  })

  it('sends exactly { runtimeKind } to ensure and keeps scheduled=false as scheduled=false', async () => {
    const request = vi.fn().mockResolvedValue({ scheduled: false, runtimeKind: 'codex-cli' })
    const outcome = await ensureProductRuntime(rpc(request), 'codex-cli')
    expect(request).toHaveBeenCalledWith('runtime.product.ensure', { runtimeKind: 'codex-cli' })
    expect(outcome).toEqual({ status: 'ok', value: { scheduled: false, runtimeKind: 'codex-cli' } })
  })

  it('probes with exactly { runtimeKind } and rejects an unreadable result', async () => {
    const request = vi.fn().mockResolvedValue({
      scheduled: true,
      completed: true,
      ready: true,
      outcome: 'ready',
      status: 'ready',
      runtimeKind: 'pi'
    })
    const outcome = await probeProductRuntime(rpc(request), 'pi')
    expect(request).toHaveBeenCalledWith('runtime.product.check', { runtimeKind: 'pi' })
    expect(outcome.status).toBe('ok')

    for (const wrong of [{ runtimeKind: 'codex-cli' }, { completed: false }, { ready: false }, { status: 'other' }]) {
      const mismatched = vi.fn().mockResolvedValue({
        scheduled: true, completed: true, ready: true, outcome: 'ready', status: 'ready', runtimeKind: 'pi', ...wrong
      })
      expect(await probeProductRuntime(rpc(mismatched), 'pi')).toMatchObject({
        status: 'rejected', code: 'local.runtime_status_schema_unsupported'
      })
    }
    const odd = vi.fn().mockResolvedValue({ ready: 'yes' })
    expect(await probeProductRuntime(rpc(odd), 'pi')).toMatchObject({
      status: 'rejected',
      code: 'local.runtime_status_schema_unsupported'
    })
  })

  it('refuses a runtime kind outside the four product kinds', async () => {
    const request = vi.fn()
    expect(await probeProductRuntime(rpc(request), 'opencode-cli' as never)).toMatchObject({
      status: 'rejected',
      code: 'local.runtime_kind_unsupported'
    })
    expect(request).not.toHaveBeenCalled()
  })

  it('opens the model catalog with the existing optional fields only', async () => {
    const request = vi.fn().mockResolvedValue({
      runtimeKind: 'codex-cli',
      cache: { status: 'fresh', observedAt: NOW, revalidateAfter: null, expiresAt: null },
      models: [],
      refreshStatus: 'not_required',
      diagnosticCode: null
    })
    await openRuntimeModelCatalog(rpc(request), 'codex-cli')
    expect(request).toHaveBeenCalledWith('runtime.modelCatalog.open', { runtimeKind: 'codex-cli' })

    request.mockClear()
    await openRuntimeModelCatalog(rpc(request), 'codex-cli', {
      waitForRefresh: true,
      target: { modelId: 'synthetic-model' }
    })
    // 非 DSH 不带 target：Core 明确拒绝。
    expect(request).toHaveBeenCalledWith('runtime.modelCatalog.open', {
      runtimeKind: 'codex-cli',
      waitForRefresh: true
    })

    request.mockClear()
    await openRuntimeModelCatalog(rpc(request), 'deepseek-harness', {
      target: { modelId: 'synthetic-model', dshSource: 'native' }
    })
    expect(request).toHaveBeenCalledWith('runtime.modelCatalog.open', {
      runtimeKind: 'deepseek-harness',
      modelId: 'synthetic-model',
      dshSource: 'native'
    })
  })

  it('rejects a catalog that belongs to another runtime', async () => {
    const request = vi.fn().mockResolvedValue({
      runtimeKind: 'pi',
      cache: { status: 'fresh', observedAt: NOW, revalidateAfter: null, expiresAt: null },
      models: [],
      refreshStatus: 'not_required',
      diagnosticCode: null
    })
    expect(await openRuntimeModelCatalog(rpc(request), 'codex-cli')).toMatchObject({
      status: 'rejected',
      code: 'local.runtime_model_catalog_mismatch'
    })
  })

  it('maps a thrown Core failure to a typed setup error', async () => {
    const request = vi.fn().mockRejectedValue(Object.assign(new Error('runtime busy'), { code: 'runtime_busy' }))
    const outcome = await probeProductRuntime(rpc(request), 'codex-cli')
    expect(outcome).toEqual({ status: 'rejected', code: 'runtime_busy', message: 'runtime busy' })
  })
})

describe('createRuntimeSetupPort', () => {
  it('binds reads and explicit actions to the same authenticated channel', async () => {
    const request = reader()
    const port = createRuntimeSetupPort(rpc(request))
    await port.read()
    await port.rescan()
    expect(request.mock.calls.map((call) => call[0])).toEqual([
      'runtime.status.get',
      'runtime.installations.list',
      'runtime.discovery.rescan'
    ])
  })

  it('exposes RuntimeSetupError for callers that need the code', () => {
    expect(new RuntimeSetupError('local.runtime_kind_unsupported', 'x').code).toBe('local.runtime_kind_unsupported')
  })
})
