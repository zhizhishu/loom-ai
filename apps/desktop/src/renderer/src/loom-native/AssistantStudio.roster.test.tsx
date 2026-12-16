import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AdapterInstallation,
  MemberRuntimeConfiguration,
  ModelDescriptor,
  PermissionOptionDescriptor,
  StoredCommandResult
} from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import type { ThreadClient } from '../camp-client'
import type { AgentProfile } from './types'
import type { AssistantRoleStarter } from './assistant-starters'
import { AssistantStudio, saveAssistantRuntimeFromStudio } from './AssistantStudio'
import { assistantRuntimeChoice, readAssistantRuntimeOptions } from './assistant-service'
import { MemberAvatar } from '../MemberAvatar'

// 弹窗在 SSR 里没有 portal；只留 children，好让名单直接进静态 HTML（先例 empty-panels-more.test.tsx）。
vi.mock('./Controls', async original => ({
  ...await original<typeof import('./Controls')>(),
  SurfaceDialog: ({ children, presentation = 'modal', title }: { children: ReactNode; presentation?: string; title: string }) =>
    createElement('section', { 'data-presentation': presentation, 'aria-label': title }, children)
}))
// 头像走真实 MemberAvatar 会去读浏览器能力；这里只验证 Studio 传下去的真实头像字段。
vi.mock('../MemberAvatar', async () => {
  const { createElement: h } = await import('react')
  return { MemberAvatar: vi.fn((props: { displayName: string }) => h('span', { className: 'member-avatar' }, props.displayName)) }
})
// 职业起点由另一条工作线落进 assistant-starters.ts；本用例用契约形状的固定夹具钉住接线，
// 这样无论那份导出是否已合入，助手名单的行为都能单独验证。
const starters = vi.hoisted((): readonly AssistantRoleStarter[] => [
  { id: 'engineer', name: '实现工程师', role: '工程实现', purpose: '把目标做成可运行的东西。', style: ['直接'] },
  { id: 'reviewer', name: '独立审查员', role: '审查', purpose: '独立检查实现与风险。', style: ['严谨'] }
])
vi.mock('./assistant-starters', async original => ({
  ...await original<typeof import('./assistant-starters')>(),
  ASSISTANT_ROLE_STARTERS: starters
}))

const environment = { client: { request: vi.fn() } } as unknown as BusinessEnvironment
const at = '2026-11-20T00:00:00.000Z'
const managedAvatar = (assetId: string) => `loom://member-avatar/managed/${assetId}`
const novaAvatar = managedAvatar('00000000-0000-0000-0000-000000000001')
const irisAvatar = managedAvatar('00000000-0000-0000-0000-000000000002')

const live = (agentId: string, displayName: string, avatarRef: string | null = null): AgentProfile => ({
  agentId, displayName, avatarRef, accent: null, teamRole: '助手',
  professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
  defaultCapabilities: [], presence: 'present', runtimeConfiguration: null,
  runtimeReadiness: { status: 'runtime_not_configured', blockers: [] },
  memberOrder: 0, version: 1, createdAt: at, updatedAt: at, removedAt: null
})

// 助手名单直接使用调用方给的当前成员；已移除成员不进入名单。
const agents: AgentProfile[] = [
  live('a-nova', 'Nova', novaAvatar),
  live('a-iris', 'Iris', irisAvatar),
  { ...live('a-retired', 'Retired'), presence: 'removed', removedAt: '2026-01-01' }
]

// 一个真实的 Claude 安装：权限描述符与 Core 的 claude_code_permission_options 一致，
// 只声明 permission_mode，没有 Codex 的 sandbox_mode；schema 也是 Core 当前下发的 1。
// Native 模型行保留 SDK 原始条目（runtimeMetadata.value 必须等于 id），
// 与 claude_code_models / ready 校验在 agent_runtime_adapter.rs:1918-2048（尤其 2001-2048）的约束一致。
const claudeNativeModelRow = {
  value: 'claude-sonnet-4-6',
  displayName: 'Claude Sonnet 4.6',
  description: 'Claude Sonnet 4.6 native selection',
  resolvedModel: 'claude-sonnet-4-6-20260219',
  aliases: ['sonnet'],
  supportsEffort: true,
  supportedEffortLevels: ['low', 'high'],
  supportsAdaptiveThinking: true
}
const claudeRuntimeDefaultModel = {
  id: 'claude-code://runtime-default',
  displayName: 'Claude Code runtime default',
  isDefault: true,
  hidden: false,
  deprecated: false,
  options: []
} satisfies ModelDescriptor
const claudeModel = {
  id: claudeNativeModelRow.value,
  displayName: claudeNativeModelRow.displayName,
  description: claudeNativeModelRow.description,
  runtimeMetadata: claudeNativeModelRow,
  isDefault: false,
  hidden: false,
  deprecated: false,
  options: [{
    key: 'effort',
    label: 'effort',
    valueType: 'enum',
    values: claudeNativeModelRow.supportedEffortLevels.map(value => ({ value, label: value })),
    defaultValue: null,
    scope: 'run'
  }]
} satisfies ModelDescriptor
// Claude ready 探针会补齐 machine-ready 能力，并带 model.catalog.initialize；
// 这些能力在写入快照前已经 sort/dedup（agent_runtime_adapter.rs:2022-2048）。
const claudeReadyCapabilities = [
  'builtin_cli.transport.v46',
  'cli.print',
  'context.charter.native_append',
  'conversation.create',
  'conversation.resume',
  'input.stream_json',
  'mcp.external_projection.additive_per_run',
  'mcp.same_name_policy.loom_wins',
  'model.catalog.initialize',
  'model.select',
  'output.json',
  'permission.mode',
  'process.interrupt',
  'session.no_persistence',
  'team_tool.allow',
  'team_tool.mcp_config',
  'workspace.additional_roots'
]
const claudePermission = {
  key: 'permission_mode',
  label: 'permission-mode',
  description: "Claude Code's native permission mode for writable non-interactive Runs. A read-only Workspace is narrowed to dontAsk and denies Runtime-native write/Shell tools; LOOM built-in operations remain available through the binding-authenticated bundled CLI.",
  valueType: 'enum',
  choices: [
    { value: 'manual', label: 'manual' },
    { value: 'acceptEdits', label: 'acceptEdits' },
    { value: 'plan', label: 'plan' },
    { value: 'dontAsk', label: 'dontAsk' },
    { value: 'auto', label: 'auto' },
    { value: 'bypassPermissions', label: 'bypassPermissions' }
  ],
  recommendedValue: 'acceptEdits',
  scope: 'run',
  risk: 'elevated',
  supported: true,
  required: true,
  unsupportedReason: null
} satisfies PermissionOptionDescriptor
const claudeDefaults = {
  adapterKind: 'claude-code-cli',
  model: { mode: 'runtime_default' },
  permissions: { adapterKind: 'claude-code-cli', schemaVersion: 1, values: { permission_mode: 'bypassPermissions' } }
} satisfies MemberRuntimeConfiguration
const claudeInstallation = {
  id: 'installation-claude',
  adapterKind: 'claude-code-cli',
  executablePath: '/opt/homebrew/bin/claude',
  commandName: 'claude',
  installationClass: 'managed_default',
  source: 'known_location',
  authScope: 'default',
  enabled: true,
  generation: 1,
  pathState: 'valid',
  version: 2,
  referencedProfileCount: 1,
  permissionOptions: [claudePermission],
  snapshot: {
    reportedVersion: '2.0.1',
    executableFingerprint: 'sha256:test',
    authenticationStatus: 'authenticated',
    probeStatus: 'ready',
    permissionSchemaVersion: 1,
    permissionSchemaDigest: 'sha256:permissions',
    capabilities: claudeReadyCapabilities,
    protocols: ['claude-code-print-v1'],
    models: [claudeRuntimeDefaultModel, claudeModel],
    permissionOptions: [claudePermission],
    observedAt: at,
    lastAttemptedAt: at,
    lastSuccessfulProbeAt: at,
    staleAt: null,
    lastError: null,
    nativeSessionCompatibilityKey: 'claude-code-cli:print-v1'
  },
  modelCatalog: {
    status: 'fresh',
    observedAt: at,
    revalidateAfter: '2026-11-20T00:01:00.000Z',
    expiresAt: '2026-11-21T00:00:00.000Z'
  },
  memberRuntimeDefaults: claudeDefaults,
  lastProbeAttempt: null,
  relocationHistory: [],
  createdAt: at,
  updatedAt: at
} satisfies AdapterInstallation

const runtimeAgent: AgentProfile = {
  ...live('a-nova', 'Nova', novaAvatar),
  version: 9,
  runtimeConfiguration: {
    adapterKind: 'claude-code-cli',
    model: { mode: 'explicit', modelId: 'claude-sonnet-4-6', options: { effort: 'high' } },
    permissions: {
      adapterKind: 'claude-code-cli',
      schemaVersion: 1,
      values: { permission_mode: 'plan' }
    }
  }
}

const applied = (payload: Record<string, unknown>): StoredCommandResult => ({
  commandId: 'runtime-command',
  commandType: 'members.runtime.set',
  status: 'applied',
  code: 'ok',
  payload,
  resultEntity: null,
  recordedAt: at
})
const clientOf = (request: ReturnType<typeof vi.fn>): ThreadClient => ({ request } as unknown as ThreadClient)

const renderStudio = () => renderToStaticMarkup(createElement(AssistantStudio, {
  open: true, environment, agents, theme: 'day', onClose: () => {}, onRefresh: async () => {}
}))

/** 只截助手名单那一块，避免与主面板里的模板文案混在一起。 */
const rosterMarkup = (html: string): string => {
  const start = html.indexOf('ln-studio-roster')
  const end = html.indexOf('ln-studio-main')
  expect(start).toBeGreaterThan(-1)
  expect(end).toBeGreaterThan(start)
  return html.slice(start, end)
}

beforeEach(() => {
  vi.mocked(MemberAvatar).mockClear()
})

describe('助手页直接使用传入的名单', () => {
  it('lists every live agent plus the create entry', () => {
    const roster = rosterMarkup(renderStudio())
    expect(roster).toContain('Nova')
    expect(roster).toContain('Iris')
    expect(roster).toContain('新建助手')
  })

  it('已移除成员不进入名单，Core 给多少就显示多少', () => {
    const roster = rosterMarkup(renderStudio())
    expect(roster).not.toContain('Retired')
    expect(roster.match(/ln-studio-person/g)).toHaveLength(3)
  })

  it('opens as a modal and binds sorting and menus only to live assistants, never the create entry', () => {
    const html = renderStudio()
    expect(html).toContain('data-presentation="modal" aria-label="助手管理"')
    const roster = rosterMarkup(html)
    expect(roster.match(/data-sortable-id="[^"]+"/g)).toEqual(['data-sortable-id="a-nova"', 'data-sortable-id="a-iris"'])
    expect(roster.match(/aria-haspopup="menu"/g)).toHaveLength(2)
    expect(roster.match(/aria-expanded="false"/g)).toHaveLength(2)
  })

  it('回显已保存头像，但不提供头像选择或编辑入口', () => {
    const roster = rosterMarkup(renderStudio())
    expect(roster.match(/class="member-avatar"/g)).toHaveLength(2)
    expect(roster).not.toContain('type="file"')
    expect(roster).not.toContain('aria-label="助手头像"')
    expect(roster).not.toContain('更换头像')
    expect(roster).not.toContain('使用这个头像')
    const avatars = vi.mocked(MemberAvatar).mock.calls.map(([props]) => props)
    expect(avatars).toEqual(expect.arrayContaining([
      expect.objectContaining({ agentId: 'a-nova', avatarRef: novaAvatar, displayName: 'Nova', size: 'workspace', decorative: true }),
      expect.objectContaining({ agentId: 'a-iris', avatarRef: irisAvatar, displayName: 'Iris', size: 'workspace', decorative: true })
    ]))
    expect(avatars.some(props => props.agentId === 'a-retired')).toBe(false)
  })
})

describe('助手运行与权限保存', () => {
  it('经 Studio 保存真实 Claude 配置，只提交描述符支持的键', async () => {
    const request = vi.fn(async (method: string) => (
      method === 'runtime.installations.list' ? [claudeInstallation] : applied({ version: 10 })
    ))
    const client = clientOf(request)
    const options = await readAssistantRuntimeOptions(client)
    const claude = options.find(option => option.kind === 'claude-code-cli')!
    expect(claude.installation?.id).toBe('installation-claude')
    expect(claude.permissionOptions.map(option => option.key)).toEqual(['permission_mode'])
    expect(claude.defaults?.permissions.values).toEqual({ permission_mode: 'bypassPermissions' })

    const choice = assistantRuntimeChoice(runtimeAgent, 'claude-code-cli', claude.installation)!
    expect(choice.permissions).toEqual({
      adapterKind: 'claude-code-cli',
      schemaVersion: 1,
      values: { permission_mode: 'plan' }
    })

    await expect(saveAssistantRuntimeFromStudio({ client, agent: runtimeAgent, choice }))
      .resolves.toEqual({ status: 'saved', version: 10 })

    expect(request.mock.calls.map(call => call[0])).toEqual([
      'runtime.installations.list',
      'members.runtime.set'
    ])
    const [, params] = request.mock.calls[1] as unknown as [string, {
      commandId: string
      command: Record<string, unknown>
    }]
    expect(typeof params.commandId).toBe('string')
    expect(params.command).toEqual({
      agentId: 'a-nova',
      expectedVersion: 9,
      adapterKind: 'claude-code-cli',
      model: choice.model,
      permissions: choice.permissions
    })
    expect(params.command).not.toHaveProperty('avatarRef')
    expect(params.command).not.toHaveProperty('capabilityKeys')
    expect(JSON.stringify(params.command)).not.toContain('sandbox_mode')
  })

  it('把 Studio 的保存失败如实返回，不伪装成成功', async () => {
    const request = vi.fn(async () => ({
      ...applied({}),
      status: 'rejected',
      code: 'runtime_permission_schema_mismatch'
    }))
    const choice = assistantRuntimeChoice(runtimeAgent, 'claude-code-cli', claudeInstallation)!
    const result = await saveAssistantRuntimeFromStudio({
      client: clientOf(request),
      agent: runtimeAgent,
      choice
    })
    expect(result.status).toBe('failed')
    if (result.status !== 'failed') throw new Error('expected failed Studio save')
    expect(result.message).toContain('权限选项已变化')
    expect(request).toHaveBeenCalledTimes(1)
  })
})
