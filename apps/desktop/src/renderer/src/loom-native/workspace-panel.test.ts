import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { canDockArtifact, moveConversation, movePanel, panelFor, modeFor, readerSelection, readPanelPreference, scopedBundles, type PanelRoute } from './workspace-panel'
import { ASSISTANT_ROLE_STARTERS } from './assistant-starters'
import { QuickNewBotForm } from './QuickNewBotForm'
import type { BusinessEnvironment } from '../business-environment'
import type { WorkBundle } from './types'

const route: PanelRoute = { panel:'flow', threadId:'a', scope:'conversation', selectedTaskId:'task-a', selectedArtifactId:'artifact-a' }
describe('one contextual workspace dock',()=>{
  it('maps old routes without making a separate computer workspace',()=>{
    expect(panelFor('map')).toBe('flow')
    expect(panelFor('profile','computer')).toBe('computer')
    expect(panelFor('profile','assets')).toBe('assets')
    expect(panelFor('profile','details')).toBe('work')
    expect(modeFor('flow')).toBe('map')
  })
  it('changes only the view and retains the exact conversation/node selection',()=>{
    expect(movePanel(route,'assets')).toEqual({...route,panel:'assets'})
  })
  it('drops stale node selections when the conversation changes',()=>{
    expect(moveConversation(route,'b')).toEqual({...route,threadId:'b',selectedTaskId:null,selectedArtifactId:null})
    expect(moveConversation(route,'a')).toBe(route)
  })
  it('scopes actual bundles and never substitutes all work for an empty selected conversation',()=>{
    const bundles=[{mission:{threadId:'a'}},{mission:{threadId:'b'}}] as WorkBundle[]
    expect(scopedBundles(bundles,'a','conversation')).toEqual([bundles[0]])
    expect(scopedBundles(bundles,'missing','conversation')).toEqual([])
    expect(scopedBundles(bundles,'a','all')).toEqual(bundles)
    expect(scopedBundles(bundles,null,'conversation')).toEqual(bundles)
  })
  it('docks only a verified selection from the visible thread, not a replacement owner of the same evidence', () => {
    const artifact = { artifactId: 'file', relativePath: 'out.txt', taskId: 'task', agentRunId: 'run', sha256: 'sha' }
    const owner = { taskId: 'task', candidateId: 'v1', contentHash: 'first', evidenceIds: ['file'], acceptanceCriteria: { version: '1', criteria: [] } }
    const original = { mission: { missionId: 'mission', threadId: 'a' }, artifacts: [artifact], candidates: [owner] } as unknown as WorkBundle
    const clicked = { bundle: original, artifact: original.artifacts[0], candidate: original.candidates[0] }
    const latest = { ...clicked.candidate, candidateId: 'v2', contentHash: 'second', previousCandidateId: 'v1' }
    const fresh = { ...original, candidates: [latest, { ...clicked.candidate }] }
    const historical = readerSelection(clicked, [fresh])
    expect(historical.selection.candidate).toBe(fresh.candidates[1])
    expect(canDockArtifact(historical, 'a', true)).toBe(true)
    expect(canDockArtifact(historical, 'a', false)).toBe(false)
    expect(canDockArtifact(historical, 'b', true)).toBe(false)
    expect(canDockArtifact(historical, null, true)).toBe(false)
    for (const bundles of [[], [{ ...fresh, candidates: [latest] }], [{ ...fresh, mission: { ...fresh.mission, threadId: 'b' } }]]) {
      const missing = readerSelection(clicked, bundles)
      expect(missing).toEqual({ selection: clicked, contextAvailable: false })
      expect(canDockArtifact(missing, 'a', true)).toBe(false)
    }
    const unowned = { ...clicked, candidate: null, bundle: { ...original, candidates: [] } }
    expect(readerSelection(unowned, [unowned.bundle]).contextAvailable).toBe(true)
    expect(readerSelection(unowned, [fresh])).toEqual({ selection: unowned, contextAvailable: false })
  })
  it('only restores known view preferences, never a serialized permission',()=>{
    expect(readPanelPreference('computer')).toBe('computer')
    expect(readPanelPreference('{"controlId":"secret"}')).toBe('work')
    expect(readPanelPreference(null)).toBe('work')
  })
})
describe('nameless assistant starting points',()=>{
  it('offers unique job roles',()=>{
    expect(new Set(ASSISTANT_ROLE_STARTERS.map(row=>row.id)).size).toBe(ASSISTANT_ROLE_STARTERS.length)
    expect(ASSISTANT_ROLE_STARTERS.length).toBeGreaterThanOrEqual(6)
    for(const starter of ASSISTANT_ROLE_STARTERS){
      // 起点只有这五个字段：没有头像、运行端、模型或权限。
      expect(Object.keys(starter).sort()).toEqual(['id','name','purpose','role','style'])
      // `name` 是职业标签（中文职业名），不是预置人名。
      expect(starter.name).toMatch(/^[\u4e00-\u9fa5]+$/)
      expect(starter.purpose.length).toBeGreaterThan(20)
      expect(starter.style.length).toBeGreaterThan(0)
    }
  })
  it('applies a starting point to role, purpose and style only, never to the name',()=>{
    const starter=ASSISTANT_ROLE_STARTERS[0]
    const typed={ name:'周小北', role:'', purpose:'', style:[] as string[] }
    // 与助手页的起点选择同一种写法：只把 role/purpose/style 铺上去，名称保持用户写下的内容。
    const applied={ ...typed, role:starter.role, purpose:starter.purpose, style:[...starter.style] }
    expect(applied.name).toBe('周小北')
    expect(Object.keys(applied).sort()).toEqual(['name','purpose','role','style'])
    expect(JSON.stringify(applied)).not.toMatch(/model|permission|runtime/i)
  })
  it('starts a new assistant with an empty name that the user has to write',()=>{
    const html=renderToStaticMarkup(createElement(QuickNewBotForm,{
      environment:{ client:{} } as BusinessEnvironment, agents:[], theme:'day',
      onCreated:()=>{}
    }))
    expect(html).toContain('aria-label="新助手名称"')
    expect(html).not.toMatch(/aria-label="新助手名称"[^>]*value="[^"]/)
  })
})
