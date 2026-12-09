import { describe, expect, it } from 'vitest'
import type { LoomDependency, LoomDependencyResolution, LoomTaskStatus } from '@contracts'
import { dependencyReadKey, graphEdgePath, layoutFactGraph, longestDependencyChain, type DependencyRead, type GraphEdge } from './graph-layout'

const edge = (source: string, target: string): GraphEdge => ({ id: `${source}:${target}`, source, target, label: 'depends on' })

const RELEASED: LoomDependencyResolution = { resolvedAt: '2026-01-02T00:00:00Z', upstreamTaskRevision: 1, candidateId: null, reviewId: null }
const dependency = (upstreamTaskId: string, downstreamTaskId: string, overrides: Partial<LoomDependency> = {}): LoomDependency => ({
  dependencyId: `${upstreamTaskId}:${downstreamTaskId}`,
  planId: 'plan_1',
  upstreamTaskId,
  downstreamTaskId,
  condition: 'task_done',
  resolvedArtifactId: null,
  resolution: null,
  createdAt: '2026-01-01T00:00:00Z',
  ...overrides
})
const task = (taskId: string, status: LoomTaskStatus = 'ready') => ({ taskId, status })
const loaded = (dependencies: LoomDependency[]): DependencyRead => ({ status: 'loaded', dependencies })

describe('fact graph layout', () => {
  it('lays out explicit dependency levels and disconnected work without inventing links', () => {
    const result = layoutFactGraph(['a', 'b', 'c', 'other'], [edge('a', 'b'), edge('b', 'c')])
    expect(result.nodes.map(node => [node.id, node.column])).toEqual([['a', 0], ['b', 1], ['c', 2], ['other', 0]])
    expect(result.edges.map(row => row.id)).toEqual(['a:b', 'b:c'])
    expect(result.cyclicIds).toEqual([])
    expect(result.nodes.every(node => node.x >= 0 && node.y >= 0)).toBe(true)
    expect(result.nodes[3]!.y).toBeGreaterThan(result.nodes[0]!.y)
  })
  it('keeps missing endpoints diagnostic rather than creating phantom work', () => {
    const missing = edge('missing', 'a')
    const result = layoutFactGraph(['a'], [missing])
    expect(result.nodes.map(node => node.id)).toEqual(['a'])
    expect(result.edges).toEqual([])
    expect(result.missingEdges).toEqual([missing])
  })
  it('terminates on cycles, keeps all actual edges and reports affected nodes', () => {
    const result = layoutFactGraph(['a', 'b', 'c', 'root'], [edge('a', 'b'), edge('b', 'a'), edge('b', 'c')])
    expect(result.cyclicIds).toEqual(['a', 'b', 'c'])
    expect(result.edges).toHaveLength(3)
    expect(result.nodes).toHaveLength(4)
    expect(Number.isFinite(result.width)).toBe(true)
    expect(result.height).toBeGreaterThan(0)
  })
  it('handles duplicate identifiers and the empty graph deterministically', () => {
    expect(layoutFactGraph(['a', 'a'], []).nodes).toHaveLength(1)
    expect(layoutFactGraph([], [])).toEqual({ nodes: [], edges: [], missingEdges: [], cyclicIds: [], width: 320, height: 220 })
  })
  it('routes forward and reverse edges with finite numeric control points', () => {
    const a = { id: 'a', x: 28, y: 28, column: 0 }
    const b = { id: 'b', x: 328, y: 156, column: 1 }
    expect(graphEdgePath(a, b)).toMatch(/^M .* C /)
    expect(graphEdgePath(b, a)).toMatch(/^M .* C /)
    expect(graphEdgePath(b, a)).not.toMatch(/NaN|Infinity/)
  })
})

describe('longest dependency chain by task count', () => {
  it('counts tasks along the explicit dependency direction and returns the chosen edges', () => {
    const chain = longestDependencyChain([task('a'), task('b'), task('c')], loaded([dependency('a', 'b'), dependency('b', 'c')]))
    expect(chain).toEqual({ status: 'known', taskIds: ['a', 'b', 'c'], edgeIds: ['a:b', 'b:c'], taskCount: 3 })
  })
  it('resolves a diamond by node order and keeps the same answer when edge input order changes', () => {
    const tasks = [task('a'), task('b'), task('c'), task('d')]
    const edges = [dependency('a', 'b'), dependency('a', 'c'), dependency('b', 'd'), dependency('c', 'd')]
    const forward = longestDependencyChain(tasks, loaded(edges))
    const reversed = longestDependencyChain(tasks, loaded([...edges].reverse()))
    expect(forward).toEqual({ status: 'known', taskIds: ['a', 'b', 'd'], edgeIds: ['a:b', 'b:d'], taskCount: 3 })
    expect(reversed).toEqual(forward)
  })
  it('follows the earlier node when the two equal-length arms are ordered differently', () => {
    const chain = longestDependencyChain([task('a'), task('c'), task('b'), task('d')], loaded([dependency('a', 'b'), dependency('a', 'c'), dependency('b', 'd'), dependency('c', 'd')]))
    expect(chain).toEqual({ status: 'known', taskIds: ['a', 'c', 'd'], edgeIds: ['a:c', 'c:d'], taskCount: 3 })
  })
  it('breaks a parallel-edge tie by dependency id instead of arrival order', () => {
    const edges = [dependency('a', 'b', { dependencyId: 'zeta' }), dependency('a', 'b', { dependencyId: 'alpha' })]
    for (const order of [edges, [...edges].reverse()]) {
      expect(longestDependencyChain([task('a'), task('b')], loaded(order)))
        .toEqual({ status: 'known', taskIds: ['a', 'b'], edgeIds: ['alpha'], taskCount: 2 })
    }
  })
  it('reports 0 for no unfinished work, 1 for an isolated task, and still a non-empty path', () => {
    expect(longestDependencyChain([], loaded([]))).toEqual({ status: 'known', taskIds: [], edgeIds: [], taskCount: 0 })
    expect(longestDependencyChain([task('solo')], loaded([]))).toEqual({ status: 'known', taskIds: ['solo'], edgeIds: [], taskCount: 1 })
    expect(longestDependencyChain([task('a', 'done'), task('b', 'canceled')], loaded([dependency('a', 'b')]))).toEqual({ status: 'known', taskIds: [], edgeIds: [], taskCount: 0 })
  })
  it('leaves terminal tasks and released dependencies out of the remaining chain', () => {
    const tasks = [task('a', 'done'), task('b'), task('c'), task('d'), task('e')]
    const edges = [dependency('a', 'b'), dependency('b', 'c'), dependency('c', 'd', { resolution: RELEASED }), dependency('d', 'e')]
    const chain = longestDependencyChain(tasks, loaded(edges))
    expect(chain).toEqual({ status: 'known', taskIds: ['b', 'c'], edgeIds: ['b:c'], taskCount: 2 })
  })
  it('picks one real task when only released edges or terminal intermediates connect unfinished work', () => {
    const tasks = [task('z'), task('a'), task('done', 'done')]
    const edges = [dependency('z', 'done'), dependency('done', 'a'), dependency('z', 'a', { resolution: RELEASED })]
    expect(longestDependencyChain(tasks, loaded(edges))).toEqual({ status: 'known', taskIds: ['z'], edgeIds: [], taskCount: 1 })
  })
  it('treats a canceled task as terminal even when its own dependency is still unreleased', () => {
    const chain = longestDependencyChain([task('a'), task('b'), task('c', 'canceled')], loaded([dependency('a', 'b'), dependency('b', 'c')]))
    expect(chain).toEqual({ status: 'known', taskIds: ['a', 'b'], edgeIds: ['a:b'], taskCount: 2 })
  })
  it('refuses a conclusion when the untouched graph still has a cycle', () => {
    const cyclic = [dependency('a', 'b', { resolution: RELEASED }), dependency('b', 'a', { resolution: RELEASED })]
    const tasks = [task('a', 'done'), task('b', 'done'), task('x'), task('y')]
    expect(longestDependencyChain(tasks, loaded([...cyclic, dependency('x', 'y')]))).toEqual({ status: 'unknown', reason: 'graph_cyclic' })
  })
  it('refuses a conclusion when a dependency endpoint is not in the loaded task set', () => {
    const edges = [dependency('a', 'b'), dependency('ghost', 'b', { resolution: RELEASED })]
    expect(longestDependencyChain([task('a'), task('b')], loaded(edges))).toEqual({ status: 'unknown', reason: 'graph_incomplete' })
  })
  it('makes no claim while the read is pending, failed, or missing', () => {
    expect(longestDependencyChain([task('a')], undefined)).toEqual({ status: 'unknown', reason: 'loading' })
    expect(longestDependencyChain([task('a')], { status: 'failed', message: '' })).toEqual({ status: 'unknown', reason: 'read_failed' })
    expect(longestDependencyChain([], { status: 'failed', message: '' })).toEqual({ status: 'unknown', reason: 'read_failed' })
  })
})

describe('dependency read identity', () => {
  it('distinguishes identities as well as revisions before reusing a loaded read', () => {
    const plan = { planId: 'plan_1', revision: 0 }, task = { taskId: 'a', revision: 1 }
    const bundle = { mission: { missionId: 'mission_1' }, plan, tasks: [task] }
    const key = dependencyReadKey([bundle])
    expect(dependencyReadKey([{ ...bundle, tasks: [{ ...task }] }])).toBe(key)
    expect(dependencyReadKey([{ ...bundle, mission: { missionId: 'mission_2' } }])).not.toBe(key)
    expect(dependencyReadKey([{ ...bundle, plan: null }])).not.toBe(key)
    expect(dependencyReadKey([{ ...bundle, plan: { ...plan, planId: 'plan_2' } }])).not.toBe(key)
    expect(dependencyReadKey([{ ...bundle, plan: { ...plan, revision: 1 } }])).not.toBe(key)
    expect(dependencyReadKey([{ ...bundle, tasks: [{ ...task, taskId: 'b' }] }])).not.toBe(key)
    expect(dependencyReadKey([{ ...bundle, tasks: [{ ...task, revision: 2 }] }])).not.toBe(key)
  })
})
