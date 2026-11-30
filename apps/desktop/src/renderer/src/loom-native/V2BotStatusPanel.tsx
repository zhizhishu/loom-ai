import type { ReactNode } from 'react'
import type { LoomClaim } from '@contracts'
import type { ArtifactSelection, LoomCandidate, WorkBundle } from './types'
import { Icon } from './icons'
import { artifactCandidateFacts, artifactVersionLabel } from './artifact-service'
import { agentRunWaitDetail } from '../../../shared/execution-presentation'
import { runCompletionChangeText, runCompletionChangeTotals } from '../run-completion-summary'
import { uiAttribute } from '../interface-language'
import { claimLeaseState, type V2ReadState, type V2RunFacts, type V2StatusFact, type V2UnavailableReason } from './v2-run-service'
import './run-status.css'

/** Read-only product surface. Each status comes from its own Core record;
 * no development fixture, model provenance or acceptance is inferred here. */
function reasonText(reason: V2UnavailableReason): string {
  const labels: Record<string, string> = {
    not_declared: uiAttribute("当前连接没有提供认领信息"),
    method_unsupported: uiAttribute("当前主机版本不支持读取认领信息"),
    interface_not_available: uiAttribute("该扩展记录暂不可用"),
    no_candidate: uiAttribute("尚未关联候选成果"),
    thread_mismatch: uiAttribute("对话已变化，请刷新"),
    mission_mismatch: uiAttribute("工作已变化，请刷新"),
    mission_required: uiAttribute("请先选择一项工作")
  }
  return uiAttribute(labels[reason] ?? uiAttribute("这项记录暂不可用"))
}
function readNote(state: V2ReadState<unknown>): string | null {
  if (state.status === 'observed') return null
  if (state.status === 'failed') return uiAttribute('读取失败：') + state.message
  if (state.status === 'unknown') return uiAttribute('回执无法识别：') + state.message
  return reasonText(state.reason)
}
const label = (status: string, labels: Record<string, string>): string => uiAttribute(labels[status] ?? status)
const taskLabel = (s: string) => label(s, { draft:uiAttribute("草稿"),ready:uiAttribute("待开始"),blocked:uiAttribute("受阻"),in_review:uiAttribute("审核中"),done:uiAttribute("已完成"),canceled:uiAttribute("已取消") })
const runLabel = (s: string) => label(s, { queued:uiAttribute("排队中"),running:uiAttribute("执行中"),waiting:uiAttribute("等待中"),succeeded:uiAttribute("执行已结束"),failed:uiAttribute("执行失败"),cancelled:uiAttribute("已取消") })
const goalLabel = (s: string) => label(s, { needs_you:uiAttribute("需要你处理"),not_started:uiAttribute("未开始"),in_progress:uiAttribute("进行中"),completed:uiAttribute("已完成") })
function statusText<T>(state: V2StatusFact<T>, render: (value:T)=>string, missing:string): string {
  return state.state === 'recorded' ? render(state.value) : state.state === 'not_recorded' ? uiAttribute(missing) : reasonText(state.reason)
}
function Group({ title, children }: { title:string; children:ReactNode }) {
  return <section className="ln-run-group"><h3>{title}</h3>{children}</section>
}
function ReadNote({ state }: { state:V2ReadState<unknown> }) {
  const text = readNote(state)
  return text === null ? null : <p className="ln-run-note" role={state.status === 'failed' || state.status === 'unknown' ? 'alert' : undefined}>{text}</p>
}
function leaseLabel(claim:LoomClaim): string {
  return label(claimLeaseState(claim), { held:uiAttribute("认领有效"),expired:uiAttribute("认领已过期"),released:uiAttribute("认领已释放") })
}
function fileName(path:string): string { return path.split(/[\\/]/u).filter(Boolean).pop() ?? path }
function latestByTime<T>(rows: readonly T[], time: (row:T)=>string): T | null {
  return rows.reduce<T | null>((latest,row)=>latest===null || time(row)>=time(latest) ? row : latest,null)
}

function blockedText(reason:string): string {
  return uiAttribute(({
    'loom.rework_budget_exhausted':uiAttribute("已达到返工次数上限，仍未通过审核。可在下方调整上限后继续。"),
    'loom.dispatch_budget_exhausted':uiAttribute("已达到执行次数上限。可在下方调整上限后继续。"),
    'loom.dispatch_previous_outcome_unknown':uiAttribute("上次执行结果尚未确认，暂时无法继续。请先查看执行记录。"),
    'loom.dispatch_recipient_unavailable':uiAttribute("负责的助手暂时无法运行，请检查它的运行设置。")
  } as Record<string,string>)[reason] ?? reason)
}

export function V2BotStatusPanel({ facts, bundle, onArtifact }: {
  facts:V2RunFacts; bundle:WorkBundle; onArtifact(selection:ArtifactSelection):void
}) {
  // A late projection must never acquire a newer bundle's review context.
  if (facts.missionId !== bundle.mission.missionId || facts.goal.mission.threadId !== bundle.mission.threadId) {
    return <p className="ln-run-note" role="alert">{uiAttribute('工作上下文已变化，请重新读取。')}</p>
  }
  const bots = facts.bots.status === 'observed' ? facts.bots.value : []
  const names = new Map(bots.map(bot => [bot.agentId, bot.displayName]))
  const resolveName = (id:string|null) => id === null ? uiAttribute('未指派') : names.get(id) || uiAttribute('其他助手')
  const titles = new Map(facts.workers.map(worker => [worker.taskId, worker.title]))
  const runs = facts.runs.status === 'observed' ? facts.runs.value : []
  const lead = facts.lead.status === 'observed' ? facts.lead.value : null
  const artifacts = facts.artifacts.map(entry => ({ entry, context: artifactCandidateFacts(bundle, entry.artifact, entry.candidate) }))
    .sort((left, right) => Number(right.context.latest) - Number(left.context.latest))
  const completionCards = bundle.tasks.map(task => {
    const candidate = latestByTime(bundle.candidates.filter(item => item.taskId === task.taskId),item=>item.createdAt)
    if (!candidate) return null
    const review = latestByTime(bundle.reviews.filter(item => item.candidateId === candidate.candidateId),item=>item.reviewedAt)
    const verification = latestByTime(bundle.verifications.filter(item => item.candidateId === candidate.candidateId),item=>item.verifiedAt)
    const report = latestByTime(bundle.artifacts.filter(item => item.taskId === task.taskId && item.relativePath.includes('.loom/acceptance/')),item=>item.createdAt)
    const run = runs.find(entry => entry.agentRunId === candidate.agentRunId) ?? null
    const changes = runCompletionChangeTotals(run?.fileChanges ?? [])
    return { task, candidate, review, verification, report, changes, commandExits: run?.commandExits ?? [] }
  }).filter(item => item !== null)
  const openArtifact = (artifact: typeof bundle.artifacts[number], candidate: LoomCandidate | null) => onArtifact({ artifact, candidate, bundle })
  return <section className="ln-run-panel" aria-label={uiAttribute('运行与成果概览')} data-mission-id={facts.missionId}>
    <div className="ln-run-goal">
      <div className="ln-run-line"><h2>{facts.goal.mission.title}</h2><span className="ln-run-badge">{goalLabel(facts.goal.mission.status)}</span></div>
      {facts.goal.mission.description && <p className="ln-run-description">{facts.goal.mission.description}</p>}
      <p className="ln-run-meta">{uiAttribute('负责人：')}{lead ? resolveName(lead.agentId) : uiAttribute('尚未确认')}
        {lead && !lead.matchesMissionLead && <span> · {uiAttribute('负责人记录不一致，请核对')}</span>}</p>
      <ReadNote state={facts.lead}/><ReadNote state={facts.bots}/>
    </div>

    {completionCards.length > 0 && <Group title={uiAttribute('完工摘要')}>
      <ul className="ln-run-list">{completionCards.map(({ task, candidate, review, verification, report, changes, commandExits }) => <li key={candidate.candidateId} className="ln-run-completion" data-completion-card={candidate.candidateId}>
        <div className="ln-run-line"><strong>{task.title}</strong><span className="ln-run-badge">{label(candidate.acceptanceStatus,{accepted:uiAttribute("已接受"),rejected:uiAttribute("已退回"),pending:uiAttribute("待验收")})}</span></div>
        <p className="ln-run-meta">{uiAttribute('核验：')}{verification ? `${label(verification.result,{passed:uiAttribute("通过"),failed:uiAttribute("未通过")})} · ${verification.method}` : uiAttribute('未核验')}</p>
        {changes && <p className="ln-run-meta">{uiAttribute('改动：')}{runCompletionChangeText(changes)}</p>}
        {commandExits.length > 0 && <ul className="ln-run-commands">{commandExits.map((entry, index) => <li key={`${entry.command}-${index}`}>
          <code>{entry.command}</code><span>{uiAttribute('退出码')} {entry.exitCode ?? uiAttribute('未记录')}</span>
        </li>)}</ul>}
        {[...new Set([...candidate.evidenceIds,...(verification?.evidenceIds ?? [])])].map(evidenceId => {
          const artifact = bundle.artifacts.find(item => item.artifactId === evidenceId)
          return artifact ? <button type="button" className="ln-text-action" key={evidenceId} onClick={()=>openArtifact(artifact,candidate)}>{uiAttribute('证据：')}{fileName(artifact.relativePath)}</button> : null
        })}
        {report && <button type="button" className="ln-text-action" onClick={()=>openArtifact(report,candidate)}>{uiAttribute('打开验收报告')}</button>}
        {candidate.acceptanceCriteria.criteria.length > 0 && <ul className="ln-run-criteria">{candidate.acceptanceCriteria.criteria.map(criterion => {
          const result = review?.criteriaResults.find(item => item.criterionId === criterion.criterionId) ?? null
          const evidenceIds = result?.evidenceIds ?? []
          return <li key={criterion.criterionId} data-criterion-id={criterion.criterionId}>
            <span>{result ? (result.satisfied ? uiAttribute('通过') : uiAttribute('未通过')) : uiAttribute('待验收')} · {criterion.text}</span>
            {evidenceIds.map(evidenceId => {
              const artifact = bundle.artifacts.find(item => item.artifactId === evidenceId)
              return artifact ? <button type="button" className="ln-text-action" key={evidenceId} onClick={()=>openArtifact(artifact,candidate)}>{fileName(artifact.relativePath)}</button> : null
            })}
          </li>
        })}</ul>}
      </li>)}</ul>
    </Group>}

    <Group title={uiAttribute('成果')}>
      {facts.artifacts.length === 0 ? <p className="ln-run-empty">{uiAttribute('还没有成果文件。')}</p>
        : <ul className="ln-run-list">{artifacts.map(({ entry, context }) => <li key={entry.artifact.artifactId} className="ln-run-artifact" data-artifact-id={entry.artifact.artifactId}>
          <button type="button" className="ln-run-file" aria-label={uiAttribute('打开产物：') + fileName(entry.artifact.relativePath)}
            onClick={()=>onArtifact({ artifact:entry.artifact,candidate:entry.candidate,bundle })}>
            <Icon name="file" size={21}/><span><strong>{fileName(entry.artifact.relativePath)}</strong><small>{artifactVersionLabel(context) ?? uiAttribute('已登记')} · {resolveName(entry.artifact.creatorId)}</small></span><Icon name="right" size={15}/>
          </button>
          <dl className="ln-run-facts">
            <div data-fact="verification"><dt>{uiAttribute('技术核验')}</dt><dd>{statusText(entry.verification,v=>uiAttribute(v.result==='passed'?uiAttribute("已通过"):uiAttribute("未通过")),uiAttribute("未核验"))}</dd></div>
            <div data-fact="review"><dt>{uiAttribute('评审记录')}</dt><dd>{statusText(entry.review,v=>uiAttribute(v.verdict==='accepted'?uiAttribute("已通过"):uiAttribute("已退回")),uiAttribute("尚无评审"))}</dd></div>
            <div data-fact="acceptance"><dt>{uiAttribute('用户接受')}</dt><dd>{statusText(entry.acceptance,v=>label(v,{accepted:uiAttribute("已接受"),rejected:uiAttribute("已拒绝"),pending:uiAttribute("待决定")}),uiAttribute("尚无结论"))}</dd></div>
          </dl>
        </li>)}</ul>}
    </Group>

    <Group title={uiAttribute('任务分工')}>
      <ReadNote state={facts.claims}/>
      {facts.workers.length === 0 ? <p className="ln-run-empty">{uiAttribute('尚无任务记录。')}</p>
        : <ul className="ln-run-list">{facts.workers.map(worker => {
          const claim = worker.claim.status==='observed' ? worker.claim.value : null
          const activeClaim = claim !== null && claimLeaseState(claim)==='held'
          return <li key={worker.taskId} className="ln-run-task" data-task-id={worker.taskId}>
            <div className="ln-run-line"><strong>{worker.title}</strong><span className="ln-run-badge">{worker.blockedReason ? uiAttribute('需要处理') : taskLabel(worker.status)}</span></div>
            <p className="ln-run-meta">{uiAttribute('负责：')}{resolveName(worker.assigneeAgentId)}
              {activeClaim && claim.claimantAgentId!==worker.assigneeAgentId && <span> · {uiAttribute('正在处理：')}{resolveName(claim.claimantAgentId)}</span>}
            </p>
            {worker.blockedReason && <p className="ln-run-note" role="status">{blockedText(worker.blockedReason)}</p>}
          </li>
        })}</ul>}
    </Group>

    <Group title={uiAttribute('执行记录')}>
      <ReadNote state={facts.runs}/>
      {facts.runs.status==='observed' && (runs.length===0 ? <p className="ln-run-empty">{uiAttribute('尚无执行记录。')}</p>
        : <ul className="ln-run-list">{runs.map(run=><li key={run.agentRunId} className="ln-run-task">
          <div className="ln-run-line"><strong>{resolveName(run.agentId)}</strong><span className="ln-run-badge">{runLabel(run.status)}</span></div>
          {run.taskId && <p className="ln-run-meta">{titles.get(run.taskId) ?? uiAttribute('关联任务不在当前列表中')}</p>}
          {run.status === 'waiting' && typeof run.waitReason === 'string' && run.waitReason.trim() !== '' && <p className="ln-run-note">{uiAttribute('等待原因：')}{uiAttribute((agentRunWaitDetail(run.waitReason) ?? (/\p{Script=Han}/u.test(run.waitReason) ? run.waitReason : uiAttribute("等待进一步处理，具体原因见来源与诊断。"))).replaceAll('Rovai AI', 'LOOM'))}</p>}
        </li>)}</ul>)}
    </Group>

    <details className="ln-run-diagnostics"><summary>{uiAttribute('来源与诊断')}</summary>
      <dl><div><dt>{uiAttribute('工作')}</dt><dd>{facts.missionId}</dd></div>
        <div><dt>{uiAttribute('认领读取')}</dt><dd>{facts.claims.status}{facts.claims.status==='unavailable' ? ' / '+facts.claims.reason : ''}</dd></div>
        {facts.claims.status==='observed' && <div><dt>{uiAttribute('主机判定时间')}</dt><dd>{facts.claims.value.evaluatedAt}</dd></div>}
        {Object.entries(facts.pendingInterfaces).map(([name,state])=><div key={name}><dt>{name}</dt><dd>{state.status+' / '+state.reason}</dd></div>)}
      </dl>
      {facts.claims.status==='observed' && facts.claims.value.claims.length===0 && <p>{uiAttribute('主机返回空认领列表')}</p>}
      {facts.claims.status==='observed' && facts.claims.value.claims.map(claim=><p key={claim.claimId}>{uiAttribute('任务：')}{claim.taskId} · {uiAttribute('认领者：')}{claim.claimantAgentId ?? uiAttribute('未记录')} · {leaseLabel(claim)} · {uiAttribute('代次：')}{claim.fenceGeneration}</p>)}
      {runs.map(run=><p key={run.agentRunId}>{uiAttribute('执行：')}{run.agentRunId}{run.status==='waiting' && run.waitReason ? ' · '+run.waitReason : ''}</p>)}
      {facts.workers.filter(worker=>worker.blockedReason).map(worker=><p key={worker.taskId}>{worker.title} · {worker.blockedReason}</p>)}
      {facts.artifacts.map(entry=><p key={entry.artifact.artifactId}>{fileName(entry.artifact.relativePath)} · sha256 {entry.artifact.sha256}</p>)}
    </details>
  </section>
}
