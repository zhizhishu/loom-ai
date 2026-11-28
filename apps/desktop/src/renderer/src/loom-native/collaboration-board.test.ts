// 夹具照抄 bot-board.test.ts 的 bundle/mission/agent 字面量风格：只给 Core 真实字段，缺省即「还没读到」。
import { expect, it } from 'vitest'
import type { AgentProfile, LoomArtifact, LoomCandidate, LoomTask, MissionRecord, WorkBundle } from './types'
import { collaborationCards } from './collaboration-board'
type Over = Record<string, unknown>
const agent = { agentId:'a', displayName:'A', presence:'present', removedAt:null, runtimeReadiness:{status:'ready',blockers:[]} } as unknown as AgentProfile
const mission = (over: Over = {}) => ({ missionId:'m', threadId:'t', title:'Mission', status:'in_progress',
  memberAgentIds:['a'], defaultLeadAgentId:'a', runningAgentIds:[], ...over }) as unknown as MissionRecord
const task = (over: Over = {}) => ({ taskId:'task-a', title:'Task', assigneeAgentId:'a', status:'done', blockedReason:null, ...over }) as unknown as LoomTask
const candidate = (over: Over = {}) => ({ candidateId:'c1', taskId:'task-a', acceptanceStatus:'pending', evidenceIds:[],
  createdAt:'2026-11-26T00:00:00Z', ...over }) as unknown as LoomCandidate
const artifact = (over: Over = {}) => ({ artifactId:'art', relativePath:'out/result.md', createdAt:'2026-11-26T00:00:00Z', ...over }) as unknown as LoomArtifact
const dispatch = (over: Over = {}) => ({ dispatchId:'d1', taskId:'task-a', kind:'execute', candidateId:null, policyRevision:1,
  recipientAgentId:'a', deliveryId:null, status:'blocked', reason:null, createdAt:'2026-11-26T00:00:00Z', ...over })
const observed = (dispatches: Over[] = []) => ({ status:'observed',
  snapshot:{ missionId:'m', policy:null, stageReviews:[], dispatches, evaluatedAt:'2026-11-26T00:00:00Z' } })
const bundle = (over: Over = {}) => ({ mission:mission(), plan:null, tasks:[], candidates:[], artifacts:[], reviews:[], verifications:[], ...over }) as unknown as WorkBundle
it('projects work items into needsYou, working and review in that precedence', () => {
 const m = mission()
 const b = bundle({ mission:m, control:observed(), artifacts:[artifact()], tasks:[
   task({ taskId:'approve', title:'Approve task' }),
   task({ taskId:'busy', title:'Busy task', status:'in_review' }),
   task({ taskId:'accepted', title:'Accepted task' }),
   task({ taskId:'seen', title:'Seen task' })
 ], candidates:[
   candidate({ candidateId:'c-approve', taskId:'approve', evidenceIds:['art'] }),
   candidate({ candidateId:'c-accepted', taskId:'accepted', acceptanceStatus:'accepted', evidenceIds:['art'] }),
   candidate({ candidateId:'c-seen', taskId:'seen', acceptanceStatus:'accepted', evidenceIds:['art'] })
 ] })
 const cards = collaborationCards([agent],[m],[b],new Set(['c-seen']))
 expect(cards.map(card => [card.key,card.bucket])).toEqual([['task:approve','needsYou'],['task:busy','working'],['task:accepted','review']])
 expect(cards[0]).toEqual({ key:'task:approve', bucket:'needsYou', reason:'待批准',
   missionTitle:'Mission', taskTitle:'Approve task', ownerAgentId:'a', ownerName:'A',
   threadId:'t', taskId:'approve', candidateId:'c-approve',
   progress:{ completed:3, total:4, current:'「Mission」 · Busy task' },
   latestArtifactTitle:'result.md', statusLabel:'等你' })
 expect(cards[1].statusLabel).toBe('审查中')
 expect(cards[2].latestArtifactTitle).toBe('result.md')
})
it('separates approval, confirmation and failure reasons and never needs you on pending or unknown control', () => {
 const broken = { ...agent, agentId:'broken', runtimeReadiness:{ status:'needs_attention', blockers:[] } } as AgentProfile
 const waiting = mission()
 const unseen = mission({ missionId:'m-unseen', threadId:'t-unseen', title:'Unseen mission' })
 const waitingBundle = bundle({ mission:waiting, artifacts:[artifact()], control:observed([
   dispatch({ dispatchId:'d-recovery', taskId:'recovery', reason:'accepted_input_outcome_unknown' }),
   dispatch({ dispatchId:'d-fail', taskId:'fail', kind:'handoff', reason:'recipient_unavailable' })
 ]), tasks:[
   task({ taskId:'fail', title:'Failed task' }),
   task({ taskId:'recovery', title:'Recovery task' })
 ], candidates:[
   candidate({ candidateId:'c-fail', taskId:'fail', evidenceIds:['art'] }),
   candidate({ candidateId:'c-recovery', taskId:'recovery' })
 ] })
 const unseenBundle = bundle({ mission:unseen, artifacts:[artifact({ artifactId:'art-unseen', relativePath:'out/unseen.md' })],
   tasks:[task({ taskId:'pending', title:'Pending task' })],
   candidates:[candidate({ candidateId:'c-pending', taskId:'pending', evidenceIds:['art-unseen'] })] })
 const cards = collaborationCards([agent,broken],[waiting,unseen],[waitingBundle,unseenBundle],new Set())
 expect(cards.map(card => [card.key,card.bucket,card.reason])).toEqual([
   ['task:fail','needsYou','出错'],
   ['runtime:broken','needsYou','出错'],
   ['task:recovery','needsYou','待确认'],
   ['task:pending','working',undefined]
 ])
 expect(cards[2].statusLabel).toBe('等你处理')
 expect(cards[1].statusLabel).toBe('运行需处理')
})
it('projects mission-level needs_you and running agents as independent cards without duplicating running work', () => {
 const needs = mission({ missionId:'m-needs', threadId:'t-needs', title:'Needs mission', status:'needs_you' })
 const running = mission({ missionId:'m-run', threadId:'t-run', title:'Running mission', runningAgentIds:['a'] })
 const busy = mission({ missionId:'m-busy', threadId:'t-busy', title:'Busy mission', runningAgentIds:['a'] })
 const busyBundle = bundle({ mission:busy, control:observed(), tasks:[task({ taskId:'busy', title:'Busy task', status:'in_review' })] })
 const cards = collaborationCards([agent],[needs,running,busy],[busyBundle],new Set())
 expect(cards.map(card => [card.key,card.bucket])).toEqual([['mission:m-needs','needsYou'],['task:busy','working'],['mission:m-run','working']])
 expect(cards[0]).toEqual({ key:'mission:m-needs', bucket:'needsYou', reason:'待批准',
   missionTitle:'Needs mission', taskTitle:null, ownerAgentId:'a', ownerName:'A', threadId:'t-needs',
   taskId:null, candidateId:null, progress:null, latestArtifactTitle:null, statusLabel:'需要你' })
 expect(cards.find(card => card.key === 'mission:m-busy')).toBeUndefined()
})
it('stays empty safe and does not invent artifact titles from unarchived evidence', () => {
 expect(collaborationCards([],[],[],new Set())).toEqual([])
 const m = mission()
 const b = bundle({ mission:m, control:observed(), tasks:[task({ taskId:'t1', title:'Task one' })],
   candidates:[candidate({ candidateId:'c1', taskId:'t1', evidenceIds:['missing'] })] })
 const [card] = collaborationCards([agent],[m],[b],new Set())
 expect(card.bucket).toBe('working')
 expect(card.latestArtifactTitle).toBeNull()
 expect(card.progress).toEqual({ completed:1, total:1, current:'「Mission」 · Task one' })
})
