/** Deterministic fact-graph layout. Missing endpoints and cycles stay diagnostic;
 * timestamps never create edges and graph geometry never mutates domain state. */
import type { LoomDependency, LoomPlan, LoomTask } from '@contracts'

export type GraphEdge = { id: string; source: string; target: string; label: string; resolved?: boolean }
export type PositionedNode = { id: string; x: number; y: number; column: number }
export type GraphLayout = { nodes: PositionedNode[]; edges: GraphEdge[]; width: number; height: number; missingEdges: GraphEdge[]; cyclicIds: string[] }
export const GRAPH_NODE_WIDTH = 218
export const GRAPH_NODE_HEIGHT = 92
const X_GAP = 82
const Y_GAP = 36
const PAD = 28

export function layoutFactGraph(ids: readonly string[], input: readonly GraphEdge[]): GraphLayout {
  const unique = [...new Set(ids)]
  const known = new Set(unique)
  const edges = input.filter(edge => known.has(edge.source) && known.has(edge.target))
  const missingEdges = input.filter(edge => !known.has(edge.source) || !known.has(edge.target))
  const indegree = new Map(unique.map(id => [id, 0]))
  const outgoing = new Map(unique.map(id => [id, [] as string[]]))
  const rank = new Map(unique.map(id => [id, 0]))
  for (const edge of edges) {
    outgoing.get(edge.source)!.push(edge.target)
    indegree.set(edge.target, indegree.get(edge.target)! + 1)
  }
  const queue = unique.filter(id => indegree.get(id) === 0)
  const visited = new Set<string>()
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const id = queue[cursor]!
    visited.add(id)
    for (const target of outgoing.get(id)!) {
      rank.set(target, Math.max(rank.get(target)!, rank.get(id)! + 1))
      indegree.set(target, indegree.get(target)! - 1)
      if (indegree.get(target) === 0) queue.push(target)
    }
  }
  // This includes nodes blocked by a cycle, deliberately not called a completed DAG.
  const cyclicIds = unique.filter(id => !visited.has(id))
  const cycleColumn = Math.max(0, ...[...visited].map(id => rank.get(id)!)) + (visited.size ? 1 : 0)
  for (const id of cyclicIds) rank.set(id, cycleColumn)
  const nextRow = new Map<number, number>()
  const nodes = unique.map(id => {
    const column = rank.get(id)!
    const row = nextRow.get(column) ?? 0
    nextRow.set(column, row + 1)
    return { id, column, x: PAD + column * (GRAPH_NODE_WIDTH + X_GAP), y: PAD + row * (GRAPH_NODE_HEIGHT + Y_GAP) }
  })
  return { nodes, edges, missingEdges, cyclicIds,
    width: Math.max(320, ...nodes.map(node => node.x + GRAPH_NODE_WIDTH + PAD)),
    height: Math.max(220, ...nodes.map(node => node.y + GRAPH_NODE_HEIGHT + PAD)) }
}

/** No receipt yet is distinct from a successful read of zero dependencies. */
export type DependencyRead =
  | { status: 'loaded'; dependencies: readonly LoomDependency[] }
  | { status: 'failed'; message: string }

type DependencyScope = {
  mission: { missionId: string }
  plan: Pick<LoomPlan, 'planId' | 'revision'> | null
  tasks: ReadonlyArray<Pick<LoomTask, 'taskId' | 'revision'>>
}

/** Replacing a task or plan can reuse its predecessor's revision number. */
export function dependencyReadKey(bundles: readonly DependencyScope[]): string {
  return JSON.stringify(bundles.map(({ mission, plan, tasks }) => [
    mission.missionId, plan && [plan.planId, plan.revision], tasks.map(task => [task.taskId, task.revision])
  ]))
}

export type DependencyChainUnknownReason = 'loading' | 'read_failed' | 'graph_incomplete' | 'graph_cyclic'
export type DependencyChain =
  | { status: 'known'; taskIds: string[]; edgeIds: string[]; taskCount: number }
  | { status: 'unknown'; reason: DependencyChainUnknownReason }

type ChainNode = {
  id: string
  order: number
  incoming: LoomDependency[]
  outdegree: number
  length: number // longest remaining suffix, including this node; zero for a terminal task
  next?: { node: ChainNode; edgeId: string }
}

// Longest-path traversal adapted from get_longest_path; see THIRD_PARTY_NOTICES.md.
// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
/** Visit leaves first, so each candidate suffix is final before its parent uses it.
 * All edges participate in cycle detection; only remaining dependencies extend a chain.
 * Keep a successor per node, not a copy of every path: O(tasks + dependencies). */
export function longestDependencyChain(
  tasks: ReadonlyArray<Pick<LoomTask, 'taskId' | 'status'>>,
  read: DependencyRead | undefined
): DependencyChain {
  if (!read) return { status: 'unknown', reason: 'loading' }
  if (read.status === 'failed') return { status: 'unknown', reason: 'read_failed' }

  const nodes = new Map<string, ChainNode>()
  for (const { taskId, status } of tasks) {
    if (nodes.has(taskId)) continue
    nodes.set(taskId, { id: taskId, order: nodes.size, incoming: [], outdegree: 0,
      length: status === 'done' || status === 'canceled' ? 0 : 1 })
  }
  for (const edge of read.dependencies) {
    const from = nodes.get(edge.upstreamTaskId), to = nodes.get(edge.downstreamTaskId)
    if (!from || !to) return { status: 'unknown', reason: 'graph_incomplete' }
    from.outdegree++
    to.incoming.push(edge)
  }

  const queue = [...nodes.values()].filter(node => node.outdegree === 0)
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const to = queue[cursor]!
    for (const edge of to.incoming) {
      const from = nodes.get(edge.upstreamTaskId)!
      if (--from.outdegree === 0) queue.push(from)
      if (edge.resolution !== null || from.length === 0 || to.length === 0) continue
      const length = 1 + to.length
      const next = from.next
      // Equal suffixes: prefer the first differing task in input order, then edge ID for parallel edges.
      if (length > from.length || (length === from.length && next &&
        (to.order < next.node.order || (to === next.node && edge.dependencyId < next.edgeId)))) {
        from.length = length
        from.next = { node: to, edgeId: edge.dependencyId }
      }
    }
  }
  if (queue.length !== nodes.size) return { status: 'unknown', reason: 'graph_cyclic' }

  // Strict comparison picks the first tied start, including a singleton when every edge is absent/released.
  let first: ChainNode | undefined
  for (const node of nodes.values()) if (node.length > (first?.length ?? 0)) first = node
  const taskIds: string[] = [], edgeIds: string[] = []
  for (let node: ChainNode | undefined = first; node; node = node.next?.node) {
    taskIds.push(node.id)
    if (node.next) edgeIds.push(node.next.edgeId)
  }
  return { status: 'known', taskIds, edgeIds, taskCount: taskIds.length }
}

export function graphEdgePath(from: PositionedNode, to: PositionedNode): string {
  const x1 = from.x + GRAPH_NODE_WIDTH
  const y1 = from.y + GRAPH_NODE_HEIGHT / 2
  const x2 = to.x
  const y2 = to.y + GRAPH_NODE_HEIGHT / 2
  if (x2 > x1) {
    const middle = x1 + (x2 - x1) / 2
    return `M ${x1} ${y1} C ${middle} ${y1}, ${middle} ${y2}, ${x2} ${y2}`
  }
  // Cyclic / reverse edges are drawn, not silently omitted or inferred away.
  const bend = Math.max(x1, x2 + GRAPH_NODE_WIDTH) + 28
  return `M ${x1} ${y1} C ${bend} ${y1}, ${bend} ${y2 - 24}, ${x2 + GRAPH_NODE_WIDTH / 2} ${to.y}`
}
