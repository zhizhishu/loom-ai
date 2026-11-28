import { beforeEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentProfile, MissionRecord } from './types'
import { BotBoard, subscribeBoardRefresh } from './BotBoard'
import { botBoardBucket, botBoardTargets, deriveTaskStatusLine, type BoardTarget } from './bot-board'
import { markViewed, readSeen, readSeenIds } from './bot-board-seen'
import type { CollabCard } from './collaboration-board'
import { RailBottom } from './LoomApp'

// 协作投影是 W1 的冻结契约（collaboration-board.test.ts 覆盖它）；面板测试只按契约夹具渲染 UI。
const board = vi.hoisted(() => ({ cards: [] as unknown[], seen: null as ReadonlySet<string> | null }))
vi.mock('./collaboration-board', () => ({
  collaborationCards: (...args: unknown[]) => { board.seen = args[3] as ReadonlySet<string>; return board.cards }
}))
vi.mock('./Controls', async original => ({ ...await original<typeof import('./Controls')>(), SurfaceDialog: ({ children }: { children: ReactNode }) => children }))

const card = (overrides: Partial<CollabCard> & Pick<CollabCard, 'key' | 'bucket'>): CollabCard => ({
  missionTitle: 'Mission', taskTitle: 'Task', ownerAgentId: 'a', ownerName: 'A',
  threadId: 'thread-1', taskId: 'task-1', candidateId: null, progress: null,
  latestArtifactTitle: null, statusLabel: '进行中', ...overrides
})
const cards: Record<'needsYou' | 'working' | 'review', CollabCard> = {
  needsYou: card({ key: 'card-approve', bucket: 'needsYou', reason: '待批准', taskTitle: '待批准卡', statusLabel: '等待验收' }),
  working: card({ key: 'card-working', bucket: 'working', taskTitle: '工作中卡' }),
  review: card({ key: 'card-review', bucket: 'review', taskTitle: '待查看卡', candidateId: 'candidate-1', latestArtifactTitle: '结果.md', statusLabel: '执行已结束' })
}
const render = (overrides: Partial<Parameters<typeof BotBoard>[0]> = {}) => renderToStaticMarkup(createElement(BotBoard, {
  open: true, agents: [], conversations: [], missions: [], bundles: [], error: null,
  refresh: async () => {}, onOpen: () => {}, onClose: () => {}, onCreate: () => {}, ...overrides
}))
beforeEach(() => { board.cards = []; board.seen = null })

it('renders inbox, badge and profile in one bottom rail',()=>{
 const html=renderToStaticMarkup(createElement(RailBottom,{children:[createElement('button',{key:'inbox'},'待发送'),createElement('small',{key:'badge'},'2'),createElement('button',{key:'profile'},'设置')]}))
 expect(html.match(/class="ln-rail-bottom"/g)).toHaveLength(1)
 const source=readFileSync(new URL('./LoomApp.tsx',import.meta.url),'utf8')
 expect(source.match(/<RailBottom>/g)).toHaveLength(1)
 expect(source.match(/className="ln-rail-bottom"/g)).toHaveLength(1)
 expect(html).toContain('待发送');expect(html).toContain('<small>2</small>');expect(html).toContain('设置')
})

it('renders exactly three work-item columns, collapsed idle rows, and an honest read failure', () => {
  board.cards = [cards.needsYou, cards.working, cards.review]
  const html = render({ error: 'offline' })
  expect(html.match(/<h3>/g)).toHaveLength(3)
  for (const label of ['要你处理', '工作中', '待查看', '空闲 0 · 离线 0', '上次更新', '刷新看板']) expect(html).toContain(label)
  const columns = html.split('<section class="ln-board-column">').slice(1)
  expect(columns).toHaveLength(3)
  expect(columns[0]).toContain('待批准卡')
  expect(columns[0]).toContain('待批准')
  expect(columns[1]).toContain('工作中卡')
  expect(columns[2]).toContain('待查看卡')
  expect(columns[2]).toContain('查看成果')
  expect(columns[0]).not.toContain('查看成果')
  expect(html).not.toContain('data-slot="empty"')
  expect(html).toContain('<details')
  expect(html).not.toContain('<details open')
  // 只读：面板不出现任何批准/写状态动作（reason 文案可以有「待批准」，动作按钮不可以）。
  expect(html).not.toMatch(/<button[^>]*>[^<]*批准/)
  expect(html).not.toContain('approvals')
  expect(board.seen).toBeInstanceOf(Set)
})

it('uses the shared empty pattern for a confirmed empty board and never for a read failure', () => {
  const html = render()
  for (const label of ['还没有工作项', '看板按要你处理、工作中、待查看投影工作项', '新建助手']) expect(html).toContain(label)
  expect(html).toContain('data-slot="empty"'); expect(html).toContain('data-slot="empty-title"'); expect(html).toContain('data-slot="empty-icon"')
  const failed = render({ error: 'offline' })
  expect(failed).toContain('状态未确认：offline')
  expect(failed).not.toContain('data-slot="empty"')
})

it('renders card facts: owner, honest status, mission progress and latest artifact', () => {
  board.cards = [card({ key: 'card-progress', bucket: 'working', missionTitle: 'Mission', taskTitle: 'Current task', ownerName: 'A', progress: { completed: 1, total: 2, current: '「Mission」 · Current task' }, latestArtifactTitle: '结果.md', statusLabel: '进行中' })]
  const html = render()
  expect(html).toContain('已完成 1 / 2 项')
  expect(html).toContain('「Mission」 · Current task')
  expect(html).toContain('最近产物：结果.md')
  expect(html).toContain('负责人 A · 进行中')
  expect(html).toContain('打开会话')
})

it('keeps the refresh signal optional and stops firing after unsubscribe', () => {
  let active = false
  let pending: (() => void) | null = null
  const subscribe = (callback: () => void) => { active = true; pending = callback; return () => { active = false; pending = null } }
  const emit = () => { if (active && pending) pending() }
  let refreshed = 0
  const stop = subscribeBoardRefresh(subscribe, () => { refreshed += 1 })
  emit(); expect(refreshed).toBe(1)
  stop(); expect(active).toBe(false)
  emit(); expect(refreshed).toBe(1)
  // 不传 subscribeRefresh：本底没有推送源，只剩打开时一次与手动刷新。
  const unsubscribe = subscribeBoardRefresh(undefined, () => { refreshed += 1 })
  unsubscribe(); expect(refreshed).toBe(1)
})

it('drops the old five-second polling loop and keeps the mobile single column honest', () => {
  const source = readFileSync(new URL('./BotBoard.tsx', import.meta.url), 'utf8')
  expect(source).not.toContain('setTimeout')
  expect(source).not.toContain(',5000)')
  expect(source).toContain('subscribeBoardRefresh(subscribeRefresh')
  expect(source).toContain('readSeenIds()')
  expect(source).not.toContain('client.request(')
  expect(source).toContain('协作面板')
  const css = readFileSync(new URL('./bot-board.css', import.meta.url), 'utf8')
  expect(css).not.toContain('min(780px')
  expect(css).toContain('@media (max-width: 700px)')
  expect(css).toContain('minmax(0, 1fr)')
  expect(css).toContain('overflow-wrap: anywhere')
  expect(css).toContain('min-height: 44px')
})

it('derives running agents from mission facts instead of inventing per-bot runtime activity',()=>{
 const agent={agentId:'a',displayName:'A'} as AgentProfile
 const mission={missionId:'m',threadId:'t',memberAgentIds:['a'],runningAgentIds:['a'],title:'Real work'} as MissionRecord
 const [target]=botBoardTargets([agent],[],[mission],[])
 expect(target?.working).toBe(true);expect(botBoardBucket(target!)).toBe('working')
 expect(target?.runtimeLabel).toBe('未配置')
 const [piTarget]=botBoardTargets([{...agent,runtimeConfiguration:{adapterKind:'pi'}} as AgentProfile],[],[mission],[])
 expect(piTarget?.runtimeLabel).toBe('Pi')
})
const base:BoardTarget={key:'bot',name:'Helper',threadId:'t',taskId:null,attention:false,working:false,title:'',status:'',online:true}
it('keeps the upstream attention, busy, unseen, idle and offline precedence',()=>{
 expect(botBoardBucket({...base,attention:true,working:true})).toBe('attention')
 expect(botBoardBucket({...base,working:true,resultId:'r'})).toBe('working')
 expect(botBoardBucket({...base,resultId:'r'})).toBe('review')
 expect(botBoardBucket({...base,resultId:'r'},'r')).toBe('idle')
 expect(botBoardBucket({...base,online:false})).toBe('offline')
 expect(botBoardTargets([],[],[],[])).toEqual([])
})

it('keys seen marks by candidate and folds legacy agent-keyed entries into the same set', () => {
  const values = new Map<string, string>([['loom.board.seen.v1:bot-a', 'candidate-old']])
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() { return values.size }
  }
  // 旧条目（agentId 键）的值本来就是 candidateId，读取时并入同一个已看集合。
  expect([...readSeenIds(storage)]).toEqual(['candidate-old'])
  expect(readSeen('candidate-old', storage)).toBeUndefined()
  markViewed('candidate-new', storage)
  expect(values.get('loom.board.seen.v1:candidate-new')).toBe('candidate-new')
  expect(readSeen('candidate-new', storage)).toBe('candidate-new')
  expect([...readSeenIds(storage)]).toEqual(['candidate-old', 'candidate-new'])
  expect(() => markViewed('candidate-bad', { ...storage, setItem: () => { throw new Error('blocked') } })).toThrow('blocked')
})

it('keeps control transitions ahead of attention and maps upstream task lines',()=>{
 for(const phase of ['stopping','interrupting'])expect(botBoardBucket({...base,phase,attention:true})).toBe('working')
 expect(botBoardBucket({...base,phase:'failed'})).toBe('attention')
 expect(deriveTaskStatusLine({status:'working',pendingPrompt:{kind:'plan'}})).toBe('待确认')
 expect(deriveTaskStatusLine({status:'working',pendingPrompt:{kind:'question'}})).toBe('待你回应')
 for(const [status,label] of [['working','进行中'],['todo','等待开始'],['blocked','受阻 · 等待前置结果'],['waiting','等待确认']])
   expect(deriveTaskStatusLine({status:'working'},{status:status!})).toBe(label)
 expect(deriveTaskStatusLine({status:'triaging'})).toBe('拆解中')
 expect(deriveTaskStatusLine({status:'waiting'})).toBe('等待前置结果')
})

it('shows assigned task ownership even before control facts are observed',()=>{
 const agent={agentId:'a',displayName:'A'} as AgentProfile
 const mission={missionId:'m',threadId:'t',memberAgentIds:['a'],runningAgentIds:[],title:'Mission'} as unknown as MissionRecord
 const bundle={mission,plan:null,tasks:[{taskId:'task-a',title:'Owned task',assigneeAgentId:'a',status:'draft'}],candidates:[],artifacts:[],reviews:[],verifications:[]} as never
 const [target]=botBoardTargets([agent],[],[mission],[bundle])
 expect(target?.title).toBe('Owned task')
 expect(target?.taskId).toBe('task-a')
})

it('uses existing presence and runtime-readiness facts for each bot live state',()=>{
 const present={agentId:'a',displayName:'A',presence:'present',removedAt:null,runtimeReadiness:{status:'ready',blockers:[]}} as unknown as AgentProfile
 const away={...present,agentId:'away',presence:'away'} as AgentProfile
 const removed={...present,agentId:'removed',removedAt:'2026-11-26T00:00:00Z'} as AgentProfile
 const broken={...present,agentId:'broken',runtimeReadiness:{status:'needs_attention',blockers:[{code:'runtime_configuration_invalid',detail:null}]}} as AgentProfile
 const rows=botBoardTargets([present,away,removed,broken],[],[],[])
 expect(rows.find(row=>row.key==='a')?.online).toBe(true)
 expect(rows.find(row=>row.key==='away')?.online).toBe(false)
 expect(rows.find(row=>row.key==='away')?.status).toBe('离开')
 expect(rows.find(row=>row.key==='removed')?.online).toBe(false)
 expect(rows.find(row=>row.key==='removed')?.status).toBe('已移除')
 const brokenRow=rows.find(row=>row.key==='broken')!
 expect(brokenRow.attention).toBe(true)
 expect(brokenRow.status).toBe('运行需处理')
 expect(botBoardBucket(brokenRow)).toBe('attention')
})

it('projects completed total and current task onto board cards',()=>{
 const agent={agentId:'a',displayName:'A',presence:'present',removedAt:null} as unknown as AgentProfile
 const mission={missionId:'m',threadId:'t',memberAgentIds:['a'],runningAgentIds:['a'],title:'Mission'} as unknown as MissionRecord
 const bundle={mission,plan:null,tasks:[
  {taskId:'done',title:'Done task',assigneeAgentId:'a',status:'done'},
  {taskId:'current',title:'Current task',assigneeAgentId:'a',status:'open'},
  {taskId:'cancelled',title:'Cancelled task',assigneeAgentId:'a',status:'canceled'}
 ],candidates:[],artifacts:[],reviews:[],verifications:[]} as never
 const [target]=botBoardTargets([agent],[],[mission],[bundle])
 expect(target.progress).toEqual({completed:1,total:2,current:'「Mission」 · Current task'})
})
