import { expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  ActiveRunWaitView,
  AgentProfile,
  LoomArtifact,
  LoomCandidate,
  LoomPlan,
  LoomTask,
  MissionRecord,
  WorkBundle,
  WorkControlFacts
} from './types'
import { BotBoard, subscribeBoardRefresh } from './BotBoard'
import { BOARD_WAIT_SUMMARY_MAX, botBoardBucket, botBoardTargets, botBoardWait, boardWaitSummary, deriveTaskStatusLine, type BoardTarget } from './bot-board'
import { markViewed, readSeen, readSeenIds } from './bot-board-seen'
import { collaborationCards } from './collaboration-board'
import { RailBottom } from './LoomApp'

// 渲染用例一律用真实 missions/bundles 走真实 collaborationCards 投影；
// 不再用 mock 的卡代替投影，避免只证明夹具形状。
vi.mock('./Controls', async original => ({ ...await original<typeof import('./Controls')>(), SurfaceDialog: ({ children }: { children: ReactNode }) => children }))

const at = '2026-11-26T00:00:00Z'
// SSR 只渲染静态标记：验证真实投影的挂载与只读文案；本文件不模拟点击。
const render = (overrides: Partial<Parameters<typeof BotBoard>[0]> = {}) => renderToStaticMarkup(createElement(BotBoard, {
  open: true, agents: [], conversations: [], missions: [], bundles: [], error: null,
  refresh: async () => {}, onOpen: () => {}, onClose: () => {}, onCreate: () => {}, ...overrides
}))

function profile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    agentId: 'a', displayName: 'A', avatarRef: null, accent: null, teamRole: '助手',
    professionalResponsibilities: '', personalityTraits: [], workingPrinciples: '', growthTopic: '',
    defaultCapabilities: [], presence: 'present', runtimeConfiguration: null,
    runtimeReadiness: { status: 'ready', blockers: [] }, memberOrder: 0, version: 1,
    createdAt: at, updatedAt: at, removedAt: null, ...overrides
  }
}
function mission(overrides: Partial<MissionRecord> & Pick<MissionRecord, 'missionId'>): MissionRecord {
  const { missionId, ...rest } = overrides
  return {
    missionId, title: 'Mission', description: '', status: 'in_progress', sourceMessageId: null,
    number: 1, hasUnread: false, threadId: `thread-${missionId}`, projectPath: '/workspace',
    projectBindingKind: 'quick_chat', detailsVersion: 1, tags: [], attachments: [], createdAt: at,
    updatedAt: at, memberAgentIds: ['a'], defaultLeadAgentId: 'a', runningAgentIds: [],
    startAvailable: false, workspaceEverCreated: false, workspaceResourcesPresent: false,
    cleanupAvailable: false, ...rest
  }
}
function task(overrides: Partial<LoomTask> & Pick<LoomTask, 'taskId'>): LoomTask {
  const { taskId, ...rest } = overrides
  return {
    taskId, planId: 'plan-1', title: `${taskId} task`, description: '',
    assigneeAgentId: 'a', status: 'ready', acceptanceCriteria: { version: 'v1', criteria: [] },
    blockedReason: null, createdAt: at, updatedAt: at, revision: 1, ...rest
  }
}
function candidate(overrides: Partial<LoomCandidate> & Pick<LoomCandidate, 'candidateId' | 'taskId'>): LoomCandidate {
  const { candidateId, taskId, ...rest } = overrides
  return {
    candidateId, taskId, agentRunId: 'run-1',
    contentHash: 'sha256:candidate', evidenceIds: [], acceptanceCriteria: { version: 'v1', criteria: [] },
    previousCandidateId: null, verificationStatus: 'verified', acceptanceStatus: 'pending',
    createdAt: at, ...rest
  }
}
function artifact(overrides: Partial<LoomArtifact> & Pick<LoomArtifact, 'artifactId' | 'taskId' | 'relativePath'>): LoomArtifact {
  const { artifactId, taskId, relativePath, ...rest } = overrides
  return {
    artifactId, planId: 'plan-1', taskId, agentRunId: 'run-1',
    relativePath, sha256: 'sha256:artifact', sizeBytes: 1,
    contentType: 'text/markdown', creatorId: 'a', createdAt: at, ...rest
  }
}
// Core 只通过 `loom_task JOIN loom_plan` 按 Mission 读取任务
// （crates/rovai-core/src/loom.rs:269-280），所以有任务的 Bundle 必然带着
// 该 Mission 的 plan，且每个 task/artifact 的 planId 指向同一份 plan。
function plan(record: MissionRecord): LoomPlan {
  return {
    planId: `plan-${record.missionId}`,
    missionId: record.missionId,
    goal: record.title,
    acceptanceCriteria: { version: 'v1', criteria: [] },
    createdAt: at,
    revision: 1
  }
}
function bundle(record: MissionRecord, overrides: Partial<Omit<WorkBundle, 'mission'>> = {}): WorkBundle {
  const recordPlan = overrides.plan ?? plan(record)
  const tasks = (overrides.tasks ?? []).map(item => ({ ...item, planId: recordPlan.planId }))
  const artifacts = (overrides.artifacts ?? []).map(item => ({ ...item, planId: recordPlan.planId }))
  return {
    mission: record,
    candidates: [],
    reviews: [],
    verifications: [],
    ...overrides,
    plan: recordPlan,
    tasks,
    artifacts
  }
}
function observedControl(missionId: string): WorkControlFacts {
  return {
    status: 'observed',
    snapshot: { missionId, policy: null, stageReviews: [], dispatches: [], evaluatedAt: at }
  }
}

it('renders inbox, badge and profile in one bottom rail',()=>{
 const html=renderToStaticMarkup(createElement(RailBottom,{children:[createElement('button',{key:'inbox'},'待发送'),createElement('small',{key:'badge'},'2'),createElement('button',{key:'profile'},'设置')]}))
 expect(html.match(/class="ln-rail-bottom"/g)).toHaveLength(1)
 const source=readFileSync(new URL('./LoomApp.tsx',import.meta.url),'utf8')
 expect(source.match(/<RailBottom>/g)).toHaveLength(1)
 expect(source.match(/className="ln-rail-bottom"/g)).toHaveLength(1)
 expect(html).toContain('待发送');expect(html).toContain('<small>2</small>');expect(html).toContain('设置')
})

it('closes the board before opening the assistant studio',()=>{
 const source=readFileSync(new URL('./LoomApp.tsx',import.meta.url),'utf8')
 expect(source).toContain('onDetails={row=>{setBoardOpen(false);manageAssistant(row.key,false)}}')
 expect(source).toContain('onCreate={()=>{setBoardOpen(false);manageAssistant(undefined,true)}}')
})

it('renders exactly three work-item columns, collapsed idle rows, and an honest read failure', () => {
  const agent = profile()
  const record = mission({ missionId: 'm-board', title: 'Board mission' })
  const approveTask = task({ taskId: 'task-approve', title: '待批准卡', status: 'done' })
  const workingTask = task({ taskId: 'task-working', title: '工作中卡', status: 'in_review' })
  const reviewTask = task({ taskId: 'task-review', title: '待查看卡', status: 'done' })
  const approveArtifact = artifact({ artifactId: 'artifact-approve', taskId: 'task-approve', relativePath: 'out/approve.md' })
  const reviewArtifact = artifact({ artifactId: 'artifact-review', taskId: 'task-review', relativePath: 'out/review.md' })
  const approveCandidate = candidate({ candidateId: 'candidate-approve', taskId: 'task-approve', evidenceIds: [approveArtifact.artifactId] })
  const reviewCandidate = candidate({ candidateId: 'candidate-review', taskId: 'task-review', acceptanceStatus: 'accepted', evidenceIds: [reviewArtifact.artifactId] })
  const bundles = [bundle(record, {
    tasks: [approveTask, workingTask, reviewTask],
    candidates: [approveCandidate, reviewCandidate],
    artifacts: [approveArtifact, reviewArtifact],
    control: observedControl(record.missionId)
  })]
  const html = render({ agents: [agent], missions: [record], bundles, error: 'offline' })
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
})

it('uses the shared empty pattern for a confirmed empty board and never for a read failure', () => {
  const html = render()
  for (const label of ['还没有工作项', '看板只读展示要你处理、工作中、待查看的工作项；先创建一个工作项，或新建一位助手开始协作。', '新建助手']) expect(html).toContain(label)
  expect(html).toContain('data-slot="empty"'); expect(html).toContain('data-slot="empty-title"'); expect(html).toContain('data-slot="empty-icon"')
  const failed = render({ error: 'offline' })
  expect(failed).toContain('状态未确认：offline')
  expect(failed).not.toContain('data-slot="empty"')
})

it('renders card facts: owner, honest status, mission progress and latest artifact', () => {
  const agent = profile()
  const workMission = mission({ missionId: 'm-work', title: 'Mission', runningAgentIds: ['a'] })
  const reviewMission = mission({ missionId: 'm-review', title: 'Review mission' })
  const doneTask = task({ taskId: 'done', title: 'Done task', status: 'done' })
  const currentTask = task({ taskId: 'current', title: 'Current task', status: 'ready' })
  const reviewTask = task({ taskId: 'review', title: 'Review task', status: 'done' })
  const reviewCandidate = candidate({ candidateId: 'candidate-review', taskId: 'review', acceptanceStatus: 'accepted', evidenceIds: ['artifact-review'] })
  const reviewArtifact = artifact({ artifactId: 'artifact-review', taskId: 'review', relativePath: 'out/结果.md' })
  const html = render({
    agents: [agent],
    missions: [workMission, reviewMission],
    bundles: [
      bundle(workMission, { tasks: [doneTask, currentTask] }),
      bundle(reviewMission, { tasks: [reviewTask], candidates: [reviewCandidate], artifacts: [reviewArtifact] })
    ]
  })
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
 const agent=profile()
 const realWork=mission({missionId:'m',title:'Real work',runningAgentIds:['a']})
 const [target]=botBoardTargets([agent],[],[realWork],[])
 expect(target?.working).toBe(true);expect(botBoardBucket(target!)).toBe('working')
 expect(target?.runtimeLabel).toBe('未配置')
 const piAgent=profile({runtimeConfiguration:{adapterKind:'pi',model:{mode:'runtime_default'},permissions:{adapterKind:'pi',schemaVersion:1,values:{}}}})
 const [piTarget]=botBoardTargets([piAgent],[],[realWork],[])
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

it('keeps ready, running, blocked and review task facts in the assistant projection',()=>{
 const readyMission=mission({missionId:'m-ready',title:'Ready mission'})
 const runningMission=mission({missionId:'m-running',title:'Running mission',runningAgentIds:['a']})
 const blockedMission=mission({missionId:'m-blocked',title:'Blocked mission'})
 const reviewMission=mission({missionId:'m-review',title:'Review mission'})
 const readyTask=task({taskId:'task-ready',title:'ready task',status:'ready'})
 const blockedTask=task({taskId:'task-blocked',title:'blocked task',status:'blocked',blockedReason:'loom.dependency_wait'})
 const targetOf=(record:MissionRecord,tasks:LoomTask[],extra:Partial<Omit<WorkBundle,'mission'>>={})=>
   botBoardTargets([profile()],[],[record],[bundle(record,{tasks,...extra})])[0]!
 const ready=targetOf(readyMission,[readyTask])
 expect(ready).toMatchObject({status:'待开始',taskId:'task-ready'})
 expect(botBoardBucket(ready)).toBe('idle')
 // 「进行中」来自 Mission 的 runningAgentIds，不是伪造一个不存在的 task.status；
 // ready 任务被该 Mission 领跑时，投影才应变成进行中。
 const running=targetOf(runningMission,[readyTask])
 expect(running).toMatchObject({status:'进行中',working:true,taskId:'task-ready'})
 expect(botBoardBucket(running)).toBe('working')
 const blocked=targetOf(blockedMission,[blockedTask])
 expect(blocked).toMatchObject({status:'受阻'})
 // 受阻仍是任务自己的事实，不冒充进行中或待处理；桶的既有优先级不变。
 expect(botBoardBucket(blocked)).toBe('idle')
 const reviewTask=task({taskId:'task-review',title:'review task',status:'done'})
 const reviewCandidate=candidate({candidateId:'candidate-review',taskId:'task-review',acceptanceStatus:'accepted',evidenceIds:['artifact-review']})
 const reviewArtifact=artifact({artifactId:'artifact-review',taskId:'task-review',relativePath:'out/result.md'})
 const reviewed=targetOf(reviewMission,[reviewTask],{candidates:[reviewCandidate],artifacts:[reviewArtifact]})
 expect(reviewed).toMatchObject({status:'已接受',resultId:'candidate-review'})
 expect(botBoardBucket(reviewed)).toBe('review')
})

it('renders the real collaborationCards three columns without promoting ready or blocked work',()=>{
 const readyMission=mission({missionId:'m-ready',title:'Ready mission'})
 const runningMission=mission({missionId:'m-running',title:'Running mission',runningAgentIds:['a']})
 const blockedMission=mission({missionId:'m-blocked',title:'Blocked mission'})
 const approveMission=mission({missionId:'m-approve',title:'Approve mission'})
 const reviewMission=mission({missionId:'m-review',title:'Review mission'})
 const readyTask=task({taskId:'task-ready',title:'Ready task',status:'ready'})
 const runningTask=task({taskId:'task-running',title:'Running task',status:'ready'})
 const blockedTask=task({taskId:'task-blocked',title:'Blocked task',status:'blocked',blockedReason:'loom.dependency_wait'})
 const approveTask=task({taskId:'task-approve',title:'Approve task',status:'done'})
 const reviewTask=task({taskId:'task-review',title:'Review task',status:'done'})
 const approveArtifact=artifact({artifactId:'artifact-approve',taskId:'task-approve',relativePath:'out/approve.md'})
 const reviewArtifact=artifact({artifactId:'artifact-review',taskId:'task-review',relativePath:'out/review.md'})
 const approveCandidate=candidate({candidateId:'candidate-approve',taskId:'task-approve',acceptanceStatus:'pending',evidenceIds:[approveArtifact.artifactId]})
 const reviewCandidate=candidate({candidateId:'candidate-review',taskId:'task-review',acceptanceStatus:'accepted',evidenceIds:[reviewArtifact.artifactId]})
 const missions=[readyMission,runningMission,blockedMission,approveMission,reviewMission]
 const bundles=[
  bundle(readyMission,{tasks:[readyTask]}),
  bundle(runningMission,{tasks:[runningTask]}),
  bundle(blockedMission,{tasks:[blockedTask]}),
  bundle(approveMission,{tasks:[approveTask],candidates:[approveCandidate],artifacts:[approveArtifact],control:observedControl(approveMission.missionId)}),
  bundle(reviewMission,{tasks:[reviewTask],candidates:[reviewCandidate],artifacts:[reviewArtifact]})
 ]
 const agent=profile()
 const projected=collaborationCards([agent],missions,bundles,new Set())
 expect(projected.map(item=>[item.key,item.bucket])).toEqual([
  ['task:task-approve','needsYou'],
  ['task:task-running','working'],
  ['task:task-review','review']
 ])
 expect(projected.some(item=>item.key==='task:task-ready')).toBe(false)
 expect(projected.some(item=>item.key==='task:task-blocked')).toBe(false)
 const html=render({agents:[agent],missions,bundles})
 const columns=html.split('<section class="ln-board-column">').slice(1)
 expect(columns).toHaveLength(3)
 expect(columns[0]).toContain('Approve task')
 expect(columns[0]).toContain('待批准')
 expect(columns[0]).not.toContain('Ready task')
 expect(columns[1]).toContain('Running task')
 expect(columns[1]).not.toContain('Blocked task')
 expect(columns[2]).toContain('Review task')
 expect(columns[2]).toContain('查看成果')
 expect(html).toContain('要你处理 1 · 工作中 1 · 待查看 1')
})

it('shows assigned task ownership even before control facts are observed',()=>{
 const agent=profile()
 const ownedMission=mission({missionId:'m'})
 const ownedTask=task({taskId:'task-a',title:'Owned task',status:'draft'})
 const [target]=botBoardTargets([agent],[],[ownedMission],[bundle(ownedMission,{tasks:[ownedTask]})])
 expect(target?.title).toBe('Owned task')
 expect(target?.taskId).toBe('task-a')
})

it('uses existing presence and runtime-readiness facts for each bot live state',()=>{
 const present=profile()
 const away=profile({agentId:'away',presence:'away'})
 const removed=profile({agentId:'removed',removedAt:'2026-11-26T00:00:00Z'})
 const broken=profile({agentId:'broken',runtimeReadiness:{status:'needs_attention',blockers:[{code:'runtime_configuration_invalid',detail:null}]}})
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
 const agent=profile()
 const progressMission=mission({missionId:'m',runningAgentIds:['a']})
 const doneTask=task({taskId:'done',title:'Done task',status:'done'})
 const currentTask=task({taskId:'current',title:'Current task',status:'ready'})
 const cancelledTask=task({taskId:'cancelled',title:'Cancelled task',status:'canceled'})
 const [target]=botBoardTargets([agent],[],[progressMission],[bundle(progressMission,{tasks:[doneTask,currentTask,cancelledTask]})])
 expect(target.progress).toEqual({completed:1,total:2,current:'「Mission」 · Current task'})
})

const waitingAgent=profile()
// 等待中的助手在这份 Mission 上有一张真实的 Mission 级工作项卡（runningAgentIds 来自 Core），
// Core 的等待原因才会落在卡上；不再用 mock 卡代替投影。
const waitingBoard=(record:MissionRecord)=>render({agents:[waitingAgent],missions:[record]})
const waitMission=(waits:Record<string,ActiveRunWaitView>,extra:Partial<MissionRecord>={})=>
 mission({missionId:'m',runningAgentIds:['a'],title:'Mission',activeRunWaits:waits,...extra})

it('shows the four explicit Core wait kinds with a short label and one summary sentence',()=>{
 const cases=[['user_approval','等你批准','等你批准：git push origin main'],
  ['gateway','等网关','网关还有 2 条输入待投递'],
  ['remote_node','等远程节点','远程节点 node-7 当前离线'],
  ['error','出错','运行失败：尚未配置运行端']] as const
 for(const [kind,label,summary] of cases){
  const waiting=waitMission({a:{kind,summary}})
  const [target]=botBoardTargets([waitingAgent],[],[waiting],[])
  expect(target.wait).toEqual({kind,label,summary,full:summary})
  // A wait fact never rewrites the existing bucket projection.
  expect(target.status).toBe('进行中');expect(botBoardBucket(target!)).toBe('working')
  const html=waitingBoard(waiting)
  expect(html).toContain(`data-wait-kind="${kind}"`)
  expect(html).toContain(`>${label}<`)
  expect(html).toContain(summary)
 }
})

it('shows nothing when Core sends no wait, an unattributed wait, or an unknown kind',()=>{
 const plain=mission({missionId:'m',runningAgentIds:['a'],title:'Mission'})
 expect(botBoardTargets([waitingAgent],[],[plain],[])[0]?.wait).toBeNull()
 expect(waitingBoard(plain)).not.toContain('ln-board-wait')
 expect(botBoardTargets([waitingAgent],[],[mission({missionId:'m',runningAgentIds:['a'],activeRunWaits:{}})],[])[0]?.wait).toBeNull()
 // Another agent's wait is not this card's fact.
 expect(botBoardTargets([waitingAgent],[],[waitMission({b:{kind:'gateway',summary:'别人的等待'}})],[])[0]?.wait).toBeNull()
 expect(waitingBoard(waitMission({b:{kind:'gateway',summary:'别人的等待'}}))).not.toContain('ln-board-wait')
 // Kinds this build does not know stay hidden instead of guessing.
 const futureWait={kind:'future_kind',summary:'x'} as unknown as ActiveRunWaitView
 expect(botBoardTargets([waitingAgent],[],[waitMission({a:futureWait})],[])[0]?.wait).toBeNull()
 expect(botBoardWait('a',[waitMission({a:futureWait})])).toBeNull()
 // A missing summary still shows the honest label only.
 const missingSummary={kind:'gateway'} as unknown as ActiveRunWaitView
 expect(botBoardTargets([waitingAgent],[],[waitMission({a:missingSummary})],[])[0]?.wait).toEqual({kind:'gateway',label:'等网关',summary:'',full:''})
})

it('attributes a wait to the card mission instead of mixing missions',()=>{
 const errorMission=waitMission({a:{kind:'error',summary:'失败一'}},{missionId:'m1',title:'One'})
 const gatewayMission=waitMission({a:{kind:'gateway',summary:'等待二'}},{missionId:'m2',title:'Two'})
 expect(botBoardWait('a',[errorMission])).toEqual({kind:'error',label:'出错',summary:'失败一',full:'失败一'})
 expect(botBoardWait('a',[errorMission,gatewayMission],'m2')).toEqual({kind:'gateway',label:'等网关',summary:'等待二',full:'等待二'})
 // No preferred match and more than one candidate is ambiguous: keep quiet.
 expect(botBoardWait('a',[errorMission,gatewayMission],'m9')).toBeNull()
 expect(botBoardWait('b',[errorMission,gatewayMission])).toBeNull()
 const [target]=botBoardTargets([waitingAgent],[],[errorMission,gatewayMission],[])
 expect(target?.wait).toEqual({kind:'error',label:'出错',summary:'失败一',full:'失败一'})
})

it('keeps a long wait summary inside a narrow card',()=>{
 const long='等你批准：'.concat('把整份发布清单逐个环境核对一遍'.repeat(6))
 const summary=boardWaitSummary(long)
 expect(Array.from(summary)).toHaveLength(BOARD_WAIT_SUMMARY_MAX)
 expect(summary.endsWith('…')).toBe(true)
 expect(long.startsWith(summary.slice(0,-1))).toBe(true)
 expect(boardWaitSummary('  等待   网关\n投递 ')).toBe('等待 网关 投递')
 expect(boardWaitSummary(null)).toBe('')
 const emoji=boardWaitSummary('🚀'.repeat(BOARD_WAIT_SUMMARY_MAX+10))
 expect(emoji.slice(0,-1)).toBe('🚀'.repeat(BOARD_WAIT_SUMMARY_MAX-1))
 const html=waitingBoard(waitMission({a:{kind:'user_approval',summary:long}}))
 expect(html).toContain(summary);expect(html).not.toContain(`>${long}<`)
 // The clipped sentence still carries its full text as the hover title.
 expect(html).toContain(`title="${long}"`)
 const css=readFileSync(new URL('./bot-board.css',import.meta.url),'utf8')
 expect(css).toMatch(/\.ln-board-wait-summary\s*\{[^}]*overflow-wrap:\s*anywhere/)
 expect(css).toMatch(/\.ln-board-wait-summary\s*\{[^}]*line-clamp:\s*2/)
 expect(css).toMatch(/\.ln-board-wait-label\s*\{[^}]*white-space:\s*nowrap/)
 expect(css).toMatch(/@media \(max-width: 700px\) \{[\s\S]*?\.ln-board-wait-summary \{ flex-basis: 100%; \}/)
})

it('puts a wait only on the card that can attribute it, once per mission and owner',()=>{
 const one=waitMission({a:{kind:'user_approval',summary:'批准一'}},{missionId:'m1',title:'One'})
 const two=waitMission({a:{kind:'gateway',summary:'等待二'}},{missionId:'m2',title:'Two'})
 const oneA=task({taskId:'task-m1-a',title:'One A',status:'ready'})
 const oneB=task({taskId:'task-m1-b',title:'One B',status:'ready'})
 const twoTask=task({taskId:'task-m2',title:'Two task',status:'ready'})
 const html=render({agents:[waitingAgent],missions:[one,two],bundles:[
  bundle(one,{tasks:[oneA,oneB]}),
  bundle(two,{tasks:[twoTask]})
 ]})
 const articles=html.split('<article').slice(1)
 expect(articles).toHaveLength(3)
 // 每张卡只认自己 Mission 的那条等待，不把别的 Mission 的等待贴过来。
 const oneCards=articles.filter(item=>item.includes('One A')||item.includes('One B'))
 expect(oneCards).toHaveLength(2)
 expect(oneCards.filter(item=>item.includes('data-wait-kind="user_approval"'))).toHaveLength(1)
 expect(oneCards.filter(item=>item.includes('批准一'))).toHaveLength(1)
 expect(oneCards.join('')).not.toContain('等待二')
 const twoCards=articles.filter(item=>item.includes('Two task'))
 expect(twoCards).toHaveLength(1)
 expect(twoCards[0]).toContain('data-wait-kind="gateway"')
 expect(twoCards[0]).toContain('等待二')
 expect(twoCards[0]).not.toContain('批准一')
 // 一条等待事实只标一处：同一 Mission 的同一助手不会在第二张卡上重复出现。
 expect(articles.filter(item=>item.includes('data-wait-kind'))).toHaveLength(2)
 // 没有负责人的工作项无法归因，就不显示——不猜。
 const unowned=waitMission({a:{kind:'user_approval',summary:'批准一'}},{missionId:'m3',title:'Unowned',defaultLeadAgentId:null})
 expect(render({agents:[waitingAgent],missions:[unowned]})).not.toContain('ln-board-wait')
})

it('keeps every application-owned board status and reason in the English catalog',()=>{
 const catalog=JSON.parse(readFileSync(new URL('../locales/en.json',import.meta.url),'utf8')) as Record<string,string>
 const keys=['要你处理','工作中','待查看','待批准','待确认','出错','等你批准','等网关','等远程节点','离开','已移除','运行需处理','需要你','进行中','空闲','待你回应','等待开始','受阻 · 等待前置结果','等待确认','拆解中','等待前置结果','运行配置需要处理','准备中','已归档','审查中','返工中','等你','已接受','受阻','等你回答','等你处理','已取消','执行已结束','计划中','待开始','未配置','无法读取本机查看标记；待查看状态可能不完整。','查看标记未能保存；稍后可能再次显示待查看。']
 expect(keys.filter(key=>catalog[key]===undefined || catalog[key].trim()==='' || /[\u4e00-\u9fff]/.test(catalog[key]))).toEqual([])
})
