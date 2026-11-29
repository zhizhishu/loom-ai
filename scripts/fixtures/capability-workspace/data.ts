import type { AgentProfile, McpServerView } from '@contracts'

export function agent(index = 0): AgentProfile {
  return {
    agentId: `agent_${index}`,
    displayName: index === 0 ? '成员甲' : `队员 ${index + 1}`,
    avatarRef: null,
    accent: null,
    teamRole: index === 0 ? '开发者' : '协作者',
    professionalResponsibilities: '',
    personalityTraits: [],
    workingPrinciples: '',
    growthTopic: '',
    defaultCapabilities: [],
    presence: 'present',
    runtimeConfiguration:
      index === 0
        ? {
            adapterKind: 'antigravity-app',
            model: { mode: 'runtime_default' },
            permissions: { adapterKind: 'antigravity-app', schemaVersion: 1, values: {} }
          }
        : null,
    runtimeReadiness: { status: 'runtime_not_configured', blockers: [] },
    memberOrder: index,
    version: 1,
    createdAt: '2026-07-24T00:00:00Z',
    updatedAt: '2026-07-24T00:00:00Z',
    removedAt: null
  }
}

export function server(overrides: Partial<McpServerView> = {}): McpServerView {
  return {
    serverId: '0241f33e-6ea5-4468-9f55-b048ffbbfdbf',
    transport: 'stdio',
    name: 'docs',
    endpoint: 'node server.mjs',
    enabled: true,
    assignedAgentIds: ['agent_0'],
    source: 'user',
    riskLevel: 'standard',
    riskAcknowledged: false,
    definitionJson: '{"mcpServers":{"docs":{"command":"node","env":{"API_TOKEN":"********"}}}}',
    configurationIssues: [{ code: 'mcp.environment_reference_missing', message: '待配置：环境变量 DOCS_TOKEN 在 MCP 启动环境中不可用。', field: 'env.API_TOKEN' }],
    ...overrides
  }
}
