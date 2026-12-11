import type { AgentProfile } from '@contracts'
import type { SettingsSectionId } from './settings-sections'

export const SETUP_CHECKLIST_ITEMS = ['assistant', 'runtime', 'mcp', 'workspace'] as const
export type SetupChecklistItem = (typeof SETUP_CHECKLIST_ITEMS)[number]
export type SetupChecklistItemState = 'done' | 'todo' | 'optional'

/** Optional items never block first-run completion and stay out of the required count. */
export const SETUP_CHECKLIST_OPTIONAL_ITEMS: readonly SetupChecklistItem[] = ['mcp']

export interface SetupChecklistInput {
  agents: ReadonlyArray<Pick<AgentProfile, 'removedAt' | 'presence' | 'runtimeConfiguration' | 'runtimeReadiness'>>
  hasWorkspaceDefault: boolean
  hasMcpConnection: boolean
}

export const SETUP_ITEM_ACTIONS: Partial<Record<SetupChecklistItem, SettingsSectionId>> = {
  runtime: 'runtime',
  mcp: 'connections',
  workspace: 'workspace'
}

export const SETUP_CHECKLIST_DISMISSED_KEY = 'loom.setup.checklist.dismissed.v1'

function agentPresent(agent: SetupChecklistInput['agents'][number]): boolean {
  return agent.removedAt === null && agent.presence !== 'removed'
}

// The same launchable statuses Core reports for a configured model; `installed_unverified`
// is a real engine that only lacks a full probe, so it must not leave the guide unfinished.
const ENGINE_READY_STATUSES = new Set<AgentProfile['runtimeReadiness']['status']>([
  'ready', 'light_ready', 'installed_unverified'
])

function agentEngineReady(agent: SetupChecklistInput['agents'][number]): boolean {
  return agentPresent(agent) && agent.runtimeConfiguration !== null
    && ENGINE_READY_STATUSES.has(agent.runtimeReadiness.status)
}

export function setupChecklistItemState(item: SetupChecklistItem, input: SetupChecklistInput): SetupChecklistItemState {
  const present = input.agents.filter(agentPresent)
  switch (item) {
    case 'assistant': return present.length > 0 ? 'done' : 'todo'
    case 'runtime': return input.agents.some(agentEngineReady) ? 'done' : 'todo'
    case 'mcp': return input.hasMcpConnection ? 'done' : 'optional'
    case 'workspace': return input.hasWorkspaceDefault ? 'done' : 'todo'
  }
}

export function setupChecklistStates(input: SetupChecklistInput): Record<SetupChecklistItem, SetupChecklistItemState> {
  return Object.fromEntries(SETUP_CHECKLIST_ITEMS.map(item => [item, setupChecklistItemState(item, input)])) as Record<SetupChecklistItem, SetupChecklistItemState>
}

export function setupChecklistRemaining(input: SetupChecklistInput): number {
  return SETUP_CHECKLIST_ITEMS.filter(item => !SETUP_CHECKLIST_OPTIONAL_ITEMS.includes(item)
    && setupChecklistItemState(item, input) === 'todo').length
}
