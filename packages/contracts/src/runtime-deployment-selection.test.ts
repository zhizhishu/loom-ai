import { describe, expect, it } from 'vitest'
import type { RuntimeDeploymentSelection, RuntimeStatus } from './index'

/**
 * 类型级回归：钉住 Core `health.get` 的 `runtimeDeploymentSelection` 契约
 * （`packages/contracts/src/index.ts:579-592`）。只钉形状，不改行为。
 *
 * - 旧 Core：整个键缺失；`RuntimeStatus` 里它必须是可选的。
 * - 新 Core：四键布尔映射，键集固定为 SELECTABLE_RUNTIMES，值只能是布尔；
 *   缺的键读作「未选择」，不是编译错误。
 */

/** SELECTABLE_RUNTIMES 的四个 Runtime：写死在这里，契约漂移时必须让本文件先失败。 */
type SelectableRuntimeKindPin = 'codex-cli' | 'pi' | 'deepseek-harness' | 'claude-code-cli'

/** 键集必须正好是这四个：多一个或少一个，下面的 `true` 都赋不给 `false`。 */
type DeploymentSelectionKeysAreExact =
  keyof RuntimeDeploymentSelection extends SelectableRuntimeKindPin
    ? SelectableRuntimeKindPin extends keyof RuntimeDeploymentSelection
      ? true
      : false
    : false

const deploymentSelectionKeysAreExact: DeploymentSelectionKeysAreExact = true

/** 旧 Core 的完整回执：RuntimeStatus 字段齐全，但没有 `runtimeDeploymentSelection`。 */
const legacyCoreStatus: RuntimeStatus = {
  hostPlatform: 'macos-arm64',
  runtimeCatalog: [
    { runtimeKind: 'codex-cli', displayName: 'Codex CLI', commandName: 'codex' }
  ],
  runtimePlatformAdmission: [
    {
      runtimeKind: 'codex-cli',
      platform: 'macos-arm64',
      status: 'qualified',
      reasonCode: null,
      evidenceRevision: null
    }
  ],
  runtimeAvailability: [
    {
      runtimeKind: 'codex-cli',
      status: 'missing',
      checking: false,
      discovery: {
        runtimeKind: 'codex-cli',
        discoveryStatus: 'missing',
        executablePath: null,
        source: 'inherited_path',
        reportedVersion: null,
        executableFingerprint: null,
        searchPathSource: 'inherited_path',
        entrypointKind: 'native_executable',
        candidateExtension: 'native',
        resolvedNativeTarget: false,
        versionProbeSucceeded: null,
        searchGeneration: 1,
        observedAt: '2026-01-01T00:00:00.000Z',
        diagnosticCode: null
      },
      installationId: null,
      reportedVersion: null,
      diagnosticCode: null,
      failure: null
    }
  ],
  searchEnvironment: {
    generation: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    pathEntryCount: 0,
    shell: {
      status: 'captured',
      interactive: false,
      shellName: null,
      entryCount: 0,
      elapsedMillis: 0
    }
  }
}

/** 新 Core 的映射：四键都在，值是布尔。 */
const currentCoreSelection: RuntimeDeploymentSelection = {
  'codex-cli': true,
  pi: true,
  'deepseek-harness': false,
  'claude-code-cli': false
}

const currentCoreStatus: RuntimeStatus = {
  ...legacyCoreStatus,
  runtimeDeploymentSelection: currentCoreSelection
}

/** 部分键合法：缺的键读作「未选择」。 */
const partialSelection: RuntimeDeploymentSelection = { 'claude-code-cli': false }
const partialStatus: RuntimeStatus = {
  ...legacyCoreStatus,
  runtimeDeploymentSelection: partialSelection
}

/** 空映射也合法：新 Core 一个都没选中；与旧 Core 的区别只在「键在不在」。 */
const emptySelection: RuntimeDeploymentSelection = {}
const emptyStatus: RuntimeStatus = { ...legacyCoreStatus, runtimeDeploymentSelection: emptySelection }

// 下面三行只有类型意义：运行时不会被任何路径读取，存在只为让 `@ts-expect-error` 有落点。
// 一旦契约被放松到「不再报错」，tsc 会反过来报「unused @ts-expect-error」。

// @ts-expect-error 值只能是布尔：字符串必须被拒。
const nonBooleanSelection: RuntimeDeploymentSelection = { 'codex-cli': 'true' }

// @ts-expect-error 值只能是布尔：数字必须被拒。
const numericSelection: RuntimeDeploymentSelection = { pi: 1 }

// @ts-expect-error 键集只有四个可选 Runtime：外来 Runtime 键必须被拒。
const foreignKeySelection: RuntimeDeploymentSelection = { 'gemini-cli': true }

describe('runtimeDeploymentSelection contract', () => {
  it('keeps an older Core receipt valid without the field', () => {
    expect('runtimeDeploymentSelection' in legacyCoreStatus).toBe(false)
    expect(legacyCoreStatus.runtimeDeploymentSelection).toBeUndefined()
  })

  it('accepts the four-key boolean map of a new Core', () => {
    expect(deploymentSelectionKeysAreExact).toBe(true)
    expect(Object.keys(currentCoreSelection)).toHaveLength(4)
    expect(currentCoreStatus.runtimeDeploymentSelection).toEqual({
      'codex-cli': true,
      pi: true,
      'deepseek-harness': false,
      'claude-code-cli': false
    })
  })

  it('reads every missing key as not selected', () => {
    expect(partialStatus.runtimeDeploymentSelection?.['codex-cli']).toBeUndefined()
    expect(partialStatus.runtimeDeploymentSelection?.['claude-code-cli']).toBe(false)
    expect(emptyStatus.runtimeDeploymentSelection).toEqual({})
  })

  it('documents the shapes rejected at compile time', () => {
    // Object.keys 固定回 string[]，不受上面被判错的声明类型影响。
    expect(Object.keys(nonBooleanSelection)).toEqual(['codex-cli'])
    expect(Object.keys(numericSelection)).toEqual(['pi'])
    expect(Object.keys(foreignKeySelection)).toEqual(['gemini-cli'])
  })
})
