import { describe, expect, it } from 'vitest'
import {
  EXECUTION_TARGET_ADAPTERS,
  executionTargetBlock,
  executionTargetDraftFromView,
  executionTargetPayload,
  isExecutionTargetAdapter,
  setTargetAdapter,
  type ExecutionTargetRuntimeDescriptor,
  type ExecutionTargetView
} from './member-execution-target-model'

/** Descriptors and selections come off the wire, so a Core may name any kind. */
function descriptor(kind: string): ExecutionTargetRuntimeDescriptor {
  return {
    adapterKind: kind,
    permissionSchemaVersion: 1,
    permissionOptions: [],
    memberRuntimeDefaults: {
      adapterKind: kind,
      model: { mode: 'runtime_default' },
      permissions: { adapterKind: kind, schemaVersion: 1, values: {} }
    },
    supportsRuntimeDefaultModel: true
  } as unknown as ExecutionTargetRuntimeDescriptor
}

const workspace = {
  nodeId: 'node_1',
  workspaceId: 'ws_1',
  workspaceRoot: '/srv/ws_1',
  missionId: 'mission_1',
  missionTitle: 'One'
}

function view(over: Partial<ExecutionTargetView> = {}): ExecutionTargetView {
  return {
    memberId: 'member_1',
    revision: 3,
    selection: null,
    availableWorkspaces: [workspace],
    runtimeDescriptors: [descriptor('claude-code-cli'), descriptor('codex-cli')],
    ...over
  }
}

function savedSelection(kind: string): NonNullable<ExecutionTargetView['selection']> {
  return {
    nodeId: 'node_1',
    workspaceId: 'ws_1',
    workspaceRoot: '/srv/ws_1',
    adapterKind: kind,
    model: { mode: 'runtime_default' },
    permissions: { adapterKind: kind, schemaVersion: 1, values: {} }
  } as unknown as NonNullable<ExecutionTargetView['selection']>
}

describe('远端运行端能力对齐', () => {
  it('只镜像 Core 准入的 Claude / Codex，不多不少', () => {
    // Core 的 `remote_admitted_adapter_kinds` 是唯一的准入来源；两边一旦分叉，
    // 界面就会先给出一个保存必然被拒绝的选择。
    expect([...EXECUTION_TARGET_ADAPTERS]).toEqual(['claude-code-cli', 'codex-cli'])
  })

  it('不把 Pi / DSH 读成一个可选的远程引擎', () => {
    expect(isExecutionTargetAdapter('claude-code-cli')).toBe(true)
    expect(isExecutionTargetAdapter('codex-cli')).toBe(true)
    // `claude-code` 是 Core 的存储别名，不是本机准入的远程种类；其余整类都不准入。
    for (const kind of ['pi', 'deepseek-harness', 'claude-code', 'kiro-cli', '']) {
      expect(isExecutionTargetAdapter(kind), kind).toBe(false)
    }
  })

  it('默认草稿只从已宣告且已准入的引擎起步', () => {
    // 即使 Core 把别的引擎排在最前，也不会变成远端默认值。
    const unverifiedFirst = view({
      runtimeDescriptors: [descriptor('pi'), descriptor('deepseek-harness'), descriptor('codex-cli')]
    })
    expect(executionTargetDraftFromView(unverifiedFirst).remote?.adapterKind).toBe('codex-cli')
    // 一个可准入的引擎都没宣告：保持本机，不编造远端目标。
    const onlyUnverified = view({ runtimeDescriptors: [descriptor('pi')] })
    const local = executionTargetDraftFromView(onlyUnverified)
    expect(local.mode).toBe('local')
    expect(local.remote).toBeNull()
  })

  it('已保存但未准入的引擎按能力缺口报告，而不是设备缺配置', () => {
    const saved = view({ selection: savedSelection('pi') })
    const draft = executionTargetDraftFromView(saved)
    // 已保存的值照原样显示，不被静默改写。
    expect(draft.mode).toBe('remote')
    expect(draft.remote?.adapterKind).toBe('pi')
    expect(executionTargetBlock(draft, saved, [])).toBe('adapter-unadmitted')
    // 换成准入引擎后保留设备与工作区，并重新可以保存。
    const switched = setTargetAdapter(draft, 'codex-cli', saved)
    expect(executionTargetBlock(switched, saved, [])).toBe('')
    expect(executionTargetPayload(switched)?.selection?.adapterKind).toBe('codex-cli')
    expect(executionTargetPayload(switched)?.selection?.workspaceId).toBe('ws_1')
  })

  it('把"Core 没宣告"和"没有远程支持"分成两个提示', () => {
    // 准入的引擎，但这台 Core 没有宣告它：仍然是缺配置，不是能力缺口。
    const silent = view({ selection: savedSelection('claude-code-cli'), runtimeDescriptors: [] })
    expect(executionTargetBlock(executionTargetDraftFromView(silent), silent, [])).toBe('adapter-required')
    // 普通准入目标照原样保存，证明收敛没有破坏正常工作位置。
    const admitted = view({ selection: savedSelection('claude-code-cli') })
    const draft = executionTargetDraftFromView(admitted)
    expect(executionTargetBlock(draft, admitted, [])).toBe('')
    const payload = executionTargetPayload(draft)
    expect(payload?.selection?.adapterKind).toBe('claude-code-cli')
    expect(payload?.selection?.nodeId).toBe('node_1')
  })
})
