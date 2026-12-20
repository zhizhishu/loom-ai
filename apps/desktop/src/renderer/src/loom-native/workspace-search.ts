import { loomLatestCandidate } from '@contracts'
import type { AgentProfile, ArtifactSelection, ConversationItem, WorkBundle, WorkItem } from './types'

export type WorkspaceSearchResults = {
  conversations: ConversationItem[]
  assistants: AgentProfile[]
  work: WorkItem[]
  artifacts: ArtifactSelection[]
  total: number
}
const normalize = (value: string): string => value.normalize('NFKC').toLocaleLowerCase().trim()
/** One query spelling for workspace results and destination hits, so a term
 *  splits and normalizes identically in both search surfaces. */
export function workspaceSearchTerms(query: string): string[] {
  return normalize(query).split(/\s+/).filter(Boolean)
}
/** Count first matches across the whole workspace, but construct only visible rows. */
function collector<T>(limit: number) {
  const ids = new Set<string>()
  const items: T[] = []
  return {
    items, ids,
    add(id: string, item: () => T) {
      if (ids.has(id)) return
      ids.add(id)
      if (items.length < limit) items.push(item())
    }
  }
}

/** Search only the current Host's read projections; opening a result never starts work.
 *  助手结果直接使用传入的名册；会话、工作与成果不受影响。 */
export function searchWorkspace(
  query: string, conversations: readonly ConversationItem[], agents: readonly AgentProfile[],
  bundles: readonly WorkBundle[], limit = 8
): WorkspaceSearchResults {
  const terms = workspaceSearchTerms(query)
  const matches = (...values: (string | null | undefined)[]): boolean => {
    const text = normalize(values.filter(Boolean).join(' '))
    return terms.every(term => text.includes(term))
  }
  const count = Math.max(1, Math.floor(limit))
  const found = collector<ConversationItem>(count)
  const assistants = collector<AgentProfile>(count)
  const work = collector<WorkItem>(count)
  const artifacts = collector<ArtifactSelection>(count)
  for (const row of conversations) {
    if (row.threadId !== null && matches(row.title, row.subtitle)) found.add(row.id, () => row)
  }
  for (const agent of agents) {
    if (!agent.removedAt && agent.presence !== 'removed' && matches(agent.displayName)) {
      assistants.add(agent.agentId, () => agent)
    }
  }
  for (const bundle of bundles) {
    const chains = new Map<string, WorkBundle['candidates']>()
    const firstEvidence = new Map<string, WorkBundle['candidates'][number]>()
    for (const candidate of bundle.candidates) {
      const taskId = candidate.taskId
      const chain = chains.get(taskId)
      if (chain) chain.push(candidate)
      else chains.set(taskId, [candidate])
      for (const id of candidate.evidenceIds) {
        if (!firstEvidence.has(id)) firstEvidence.set(id, candidate)
      }
    }
    for (const task of bundle.tasks) {
      if (matches(task.title, task.description, bundle.mission.title)) work.add(task.taskId, () => ({
        task, mission: bundle.mission, candidate: loomLatestCandidate(task.taskId, chains.get(task.taskId) ?? [])
      }))
    }
    for (const artifact of bundle.artifacts) {
      if (matches(artifact.relativePath, bundle.mission.title)) artifacts.add(artifact.artifactId, () => ({
        artifact, bundle, candidate: firstEvidence.get(artifact.artifactId) ?? null
      }))
    }
  }
  return {
    conversations: found.items, assistants: assistants.items, work: work.items, artifacts: artifacts.items,
    total: found.ids.size + assistants.ids.size + work.ids.size + artifacts.ids.size
  }
}
