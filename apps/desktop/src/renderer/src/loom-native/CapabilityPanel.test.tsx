import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { AgentRunDiagnosticView, McpExposureEntry, SkillExposureEntry } from '@contracts'
import type { CapabilityItem, LocalHookReviewScope } from '../member-catalog-model'
import { selectRefusal } from '../member-catalog-model'
import { CapabilityRow, RunDetails, hookRunSupport, hookScopeHint, refusalMessage, runLoadSummary } from './CapabilityPanel'
import type { RunDeliveryEvidence } from './CapabilityPanel'

// A reviewed Local Hook belongs to the machine it runs on; a remote Pi scope could
// never be enabled (`remote_pi_local_hook_refused`), so the fixture is local Pi.
const scope: LocalHookReviewScope = {
  scopeKind: 'local',
  memberId: 'agent_1',
  campId: 'camp_1',
  executionHostId: 'host_1',
  workspaceRoot: '/srv/repo',
  workspaceAuthority: { kind: 'camp', campId: 'camp_1' },
  adapterKind: 'pi',
  permissionsDigest: 'sha256:permissions',
  permissions: { adapterKind: 'pi', schemaVersion: 1, values: { loom_file_access: 'workspace_workflow' } }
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

describe('hook support per run scope', () => {
  it('keeps local Pi and DSH hooks real, and says so plainly elsewhere', () => {
    expect(hookRunSupport('pi')).toBe('local')
    expect(hookRunSupport('pi', 'local')).toBe('local')
    expect(hookRunSupport('deepseek-harness')).toBe('local')
    expect(hookRunSupport('pi', 'remote')).toBe('remote')
    expect(hookRunSupport('claude-code-cli')).toBe('unsupported')
    expect(hookRunSupport('codex-cli')).toBe('unsupported')
  })
})

describe('collapsed run details', () => {
  it('renders nothing when the assistant has never run', () => {
    expect(renderToStaticMarkup(createElement(RunDetails, { runId: null, evidence: null }))).toBe('')
  })

  it('renders one plain sentence with the skills and tools the last run loaded', () => {
    const summary = runLoadSummary(delivered({ skills: [skillEntry(), skillEntry({ name: 'deploy', status: 'shadowed' })], mcp: [mcpEntry()] }))
    expect(summary.skills).toBe(1)
    expect(summary.tools).toBe(1)
    const html = renderToStaticMarkup(createElement(RunDetails, { runId: 'run_1', evidence: delivered({ skills: [skillEntry()], mcp: [mcpEntry()] }) }))
    expect(html).toContain('运行详情')
    expect(html).toContain('上次运行加载了 1 个技能、1 个工具')
    expect(html).not.toContain('<details open')
    expect(html).not.toContain('交付')
  })

  it('lists each item that did not load with a plain reason', () => {
    const summary = runLoadSummary(delivered({
      skills: [skillEntry({ name: 'deploy', status: 'shadowed' })],
      mcp: [mcpEntry({ name: 'browser', status: 'unassigned' }), mcpEntry({ name: 'db', status: 'disabled' })]
    }))
    expect(summary.issues).toEqual([
      { name: 'deploy', reason: '被同名技能覆盖' },
      { name: 'browser', reason: '没有分配给这个助手' },
      { name: 'db', reason: '已停用' }
    ])
    const html = renderToStaticMarkup(createElement(RunDetails, { runId: 'run_1', evidence: delivered({ skills: [skillEntry({ name: 'deploy', status: 'shadowed' })] }) }))
    expect(html).toContain('deploy')
    expect(html).toContain('被同名技能覆盖')
  })

  it('says when the last run left no load record instead of inventing one', () => {
    const html = renderToStaticMarkup(createElement(RunDetails, { runId: 'run_1', evidence: null }))
    expect(html).toContain('这次运行的加载情况没有记录。')
    expect(html).not.toContain('加载了')
  })
})
