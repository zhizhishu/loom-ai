import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentRunDiagnosticView, McpExposureEntry, SkillExposureEntry } from '@contracts'
import type { CapabilityItem, HookReviewScope } from '../member-catalog-model'
import { selectRefusal } from '../member-catalog-model'
import { CapabilityRow, RunDeliveryLine, capabilityDeliveryProof, hookScopeHint, refusalMessage } from './CapabilityPanel'
import type { RunDeliveryEvidence } from './CapabilityPanel'

const scope: HookReviewScope = {
  memberId: 'agent_1',
  missionId: 'mission_1',
  campId: 'camp_1',
  workspaceId: 'ws_1',
  nodeId: 'node_1',
  workspaceRoot: '/srv/repo',
  workspaceGeneration: 3,
  workspaceTokenDigest: 'sha256:token',
  adapterKind: 'pi'
}

function hook(over: Partial<CapabilityItem> = {}): CapabilityItem {
  return {
    id: 'guard',
    kind: 'hook',
    name: 'guard',
    note: '',
    source: 'hook 目录',
    scope: 'project',
    selected: false,
    origin: 'explicit',
    toolNames: [],
    risk: 'high',
    hookDefinition: {
      body: 'stop: npm run lint',
      definitionDigest: 'sha256:def-guard',
      reviewed: true,
      reviewScope: scope,
      scopeDigest: 'sha256:scope-guard'
    },
    ...over
  }
}

function row(item: CapabilityItem): string {
  return renderToStaticMarkup(createElement(CapabilityRow, {
    item,
    icon: 'branch',
    saving: false,
    refusal: selectRefusal(item),
    onToggle: () => {}
  }))
}

describe('hook rows without a Core-owned definition', () => {
  it('says it cannot be enabled now, without claiming it is never supported', () => {
    const html = row(hook({ hookDefinition: null }))
    expect(html).toContain('当前运行范围没有可审阅的 Hook 定义，暂不能启用')
    expect(html).toContain('disabled=""')
    expect(html).toContain('title="当前运行范围没有可审阅的 Hook 定义，暂不能启用"')
    expect(html).not.toMatch(/永不支持|永远不支持/)
  })

  it('keeps an already selected hook cancellable and explains the real state', () => {
    const html = row(hook({ hookDefinition: null, selected: true }))
    expect(html).toContain('当前运行范围没有可执行的 Hook 配置；可取消选择')
    expect(html).toContain('aria-checked="true"')
    expect(html).not.toContain('disabled=""')
    expect(selectRefusal(hook({ hookDefinition: null, selected: true }))).toBe('')
  })

  it('leaves a hook with the complete Core definition enabled and inspectable', () => {
    const html = row(hook())
    expect(html).not.toContain('disabled=""')
    expect(html).not.toContain('暂不能启用')
    expect(html).toContain('查看 Hook 正文和范围')
    expect(html).toContain('stop: npm run lint')
    expect(html).toContain('/srv/repo')
  })

  it('still keeps the existing source failure wording and its own gate', () => {
    const html = row(hook({ hookDefinition: null, sourceError: '来源已删除' }))
    expect(html).toContain('来源不可用')
    expect(html).toContain('disabled=""')
    expect(html).toContain('title="这个能力的来源当前不可用，请先重新读取。"')
  })

  it('never puts the hook-scope wording on a non-hook row', () => {
    const skill: CapabilityItem = { ...hook({ hookDefinition: null }), kind: 'skill', id: 'lint-skill' }
    expect(hookScopeHint(skill)).toBe('')
    expect(selectRefusal(skill)).toBe('')
    expect(row(skill)).not.toContain('暂不能启用')
    expect(row(skill)).not.toContain('disabled=""')
  })

  it('maps each refusal to its own sentence', () => {
    expect(refusalMessage('')).toBe('')
    expect(refusalMessage('source')).toBe('这个能力的来源当前不可用，请先重新读取。')
    expect(refusalMessage('hook-scope')).toBe('当前运行范围没有可审阅的 Hook 定义，暂不能启用')
  })
})

function manifest(over: Partial<AgentRunDiagnosticView['contextManifest']> = {}): AgentRunDiagnosticView['contextManifest'] {
  return {
    manifestId: 'manifest_1',
    renderedPayloadDigest: 'sha256:rendered',
    charterDeliveryMode: null,
    threadMessageBoundarySequence: 42,
    skillExposureDigest: null,
    mcpExposureDigest: null,
    mcpProjectionDigest: null,
    attachmentDigest: null,
    ...over
  }
}

function delivered(over: Partial<RunDeliveryEvidence> = {}): RunDeliveryEvidence {
  return {
    agentRunId: 'run_0123456789abcdef',
    status: 'succeeded',
    manifest: manifest(),
    delivery: 'accepted',
    skills: [],
    mcp: [],
    ...over
  }
}

function skillEntry(over: Partial<SkillExposureEntry> = {}): SkillExposureEntry {
  return {
    skillId: 'skill_1',
    name: 'lint',
    revisionId: 'rev_1',
    contentDigest: 'sha256:skill',
    groupKey: 'pi',
    deliveredViaGroupKey: 'pi',
    status: 'ready',
    entryPath: '/skills/lint',
    reasonCode: null,
    conflictStatuses: [],
    ...over
  }
}

function mcpEntry(over: Partial<McpExposureEntry> = {}): McpExposureEntry {
  return {
    serverId: 'mcp_1',
    name: 'browser',
    runtimeName: 'browser',
    transport: 'stdio',
    configDigest: 'sha256:mcp',
    status: 'ready',
    reason: null,
    ...over
  }
}

describe('this-run delivery proof', () => {
  it('keeps everything unproven until one concrete run has a receipt', () => {
    expect(capabilityDeliveryProof('skill', null)).toMatchObject({ state: 'unread' })
    const html = renderToStaticMarkup(createElement(RunDeliveryLine, { kind: 'skill', evidence: null }))
    expect(html).toContain('本次运行还没有可读的交付回执')
    expect(html).not.toMatch(/交付了|已加载/)
  })

  it('proves only the skills the run really delivered, one entry at a time', () => {
    const proof = capabilityDeliveryProof('skill', delivered({ skills: [skillEntry(), skillEntry({ name: 'deploy', status: 'shadowed' })] }))
    expect(proof.state).toBe('delivered')
    expect(proof.headline).toContain('1 项技能')
    expect(proof.detail).toContain('deploy（shadowed）')
  })

  it('never lets a manifest digest stand in for a loaded skill', () => {
    const proof = capabilityDeliveryProof('skill', delivered({ manifest: manifest({ skillExposureDigest: 'sha256:0123456789abcdef' }) }))
    expect(proof.state).toBe('unproven')
    expect(proof.detail).toContain('sha256:01234')
    expect(proof.detail).toContain('不能证明某个技能被加载')
  })

  it('never reports a hook as loaded, even with a complete accepted receipt', () => {
    const receipt = delivered({ manifest: manifest({ skillExposureDigest: 'sha256:skills', mcpExposureDigest: 'sha256:mcp', mcpProjectionDigest: 'sha256:projection', charterDeliveryMode: 'native_append' }) })
    expect(capabilityDeliveryProof('hook', receipt).state).toBe('unproven')
    const html = renderToStaticMarkup(createElement(RunDeliveryLine, { kind: 'hook', evidence: receipt }))
    expect(html).toContain('data-capability-delivery="unproven"')
    expect(html).toContain('不能当作它已经加载或执行')
    expect(html).not.toContain('is-saved')
  })

  it('separates a failed or refused delivery from an unknown one', () => {
    expect(capabilityDeliveryProof('mcp', delivered({ status: 'failed' })).state).toBe('not-delivered')
    expect(capabilityDeliveryProof('mcp', delivered({ status: 'cancelled' })).state).toBe('not-delivered')
    expect(capabilityDeliveryProof('mcp', delivered({ delivery: 'not_accepted' })).state).toBe('not-delivered')
    expect(capabilityDeliveryProof('mcp', delivered({ delivery: 'delivery_unknown' })).state).toBe('unproven')
    expect(capabilityDeliveryProof('mcp', delivered({ delivery: 'prepared' })).state).toBe('unproven')
    expect(capabilityDeliveryProof('mcp', delivered({ delivery: null })).state).toBe('unproven')
    expect(capabilityDeliveryProof('mcp', delivered({ status: 'queued' })).state).toBe('unproven')
  })

  it('names the real reason a connection did not load', () => {
    const proof = capabilityDeliveryProof('mcp', delivered({ mcp: [mcpEntry({ status: 'unassigned' })] }))
    expect(proof.state).toBe('not-delivered')
    expect(proof.detail).toContain('browser（未分配给这个助手）')
    expect(capabilityDeliveryProof('mcp', delivered({ mcp: [mcpEntry()] })).state).toBe('delivered')
    expect(capabilityDeliveryProof('mcp', delivered({ mcp: [mcpEntry()] })).detail).toContain('不代表已连接')
  })

  it('proves rules through the receipt channel and says there is no per-rule list', () => {
    const proof = capabilityDeliveryProof('rule', delivered({ manifest: manifest({ charterDeliveryMode: 'native_append' }) }))
    expect(proof.state).toBe('delivered')
    expect(proof.detail).toContain('不是逐条规则的交付清单')
    expect(capabilityDeliveryProof('rule', delivered({ manifest: manifest({ charterDeliveryMode: null, renderedPayloadDigest: null }) })).state).toBe('not-delivered')
    expect(capabilityDeliveryProof('rule', delivered({ manifest: manifest({ charterDeliveryMode: null, renderedPayloadDigest: 'sha256:rendered' }) })).state).toBe('unproven')
  })

  it('shows exactly the run the receipt belongs to, never another one', () => {
    const first = renderToStaticMarkup(createElement(RunDeliveryLine, { kind: 'rule', evidence: delivered({ agentRunId: 'run_aaaaaaaa1111' }) }))
    const second = renderToStaticMarkup(createElement(RunDeliveryLine, { kind: 'rule', evidence: delivered({ agentRunId: 'run_bbbbbbbb2222' }) }))
    expect(first).toContain('run_aaaa')
    expect(first).not.toContain('run_bbbb')
    expect(second).toContain('run_bbbb')
    expect(second).not.toContain('run_aaaa')
  })
})
