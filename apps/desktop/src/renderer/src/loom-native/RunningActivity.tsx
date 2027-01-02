import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { AgentRunView } from '@contracts'
import { formatExecutionDuration } from '../execution-run-summary'
import { runtimeFailureMessage } from '../RuntimeFailureNotice'
import { agentRunPresentation } from '../../../shared/execution-presentation'
import { uiAttribute, useInterfaceLanguage } from '../interface-language'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { Icon } from './icons'
import { manualRetryUx } from './retry-ux'
import { formatRunProgressSummary, type RunProgressKind } from './run-progress-summary'
import { Avatar, type BotLivingState } from './Avatar'
import type { AgentProfile } from './types'
import './run-status.css'
import './running-activity.css'

/*
 * 搬运自 Mikka `components/ui/thinking-loader-clean.tsx`（affectUI thinking loader，
 * https://www.affectui.com/components/thinking-loader，MIT）。标签由调用端传入，服务端渲染跳过量宽。
 *
 * MIT License. Copyright (c) 2026 Florian Höller (adfects).
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
 * documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
 * rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
 * persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright notice
 * and this permission notice shall be included in all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED.
 */

export type ThinkingLoaderProps = {
  /** Labels to walk through, one after another */
  phases?: string[]
  /** Time per phase, in ms */
  interval?: number
  /** Show a specific phase instead of advancing on a timer – e.g. from your stream events */
  phase?: number
  /** Start over after the last phase instead of holding it */
  loop?: boolean
  /** Finished: the spinner turns into a check and the label into doneLabel */
  done?: boolean
  /** Label once done – a string, or a function that gets the seconds since the loader started */
  doneLabel?: string | ((seconds: number) => string)
  size?: 'sm' | 'md'
  /** "pill" = bordered capsule, "plain" = just the spinner and the label, e.g. inside a chat bubble */
  variant?: 'pill' | 'plain'
  className?: string
}

const RAYS = Array.from({ length: 8 }, (_, i) => i)
// 75s reads "1m 15s", a long run "2h 05m" or "3d 4h"
const took = (s: number) => {
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h}h ${String(m % 60).padStart(2, '0')}m` : `${Math.floor(h / 24)}d ${h % 24}h`
}

const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export function ThinkingLoader({
  phases: phasesProp,
  interval: intervalProp = 2200,
  phase,
  loop = false,
  done = false,
  doneLabel = (s) => `Thought for ${took(s)}`,
  size = 'md',
  variant = 'pill',
  className
}: ThinkingLoaderProps) {
  // An empty or missing list still says something; 0 or NaN never spins the timer every frame
  const given = Array.isArray(phasesProp) ? phasesProp.map((p) => String(p ?? '')) : []
  const phases = given.length ? given : [uiAttribute('正在处理')]
  const interval = Number.isFinite(intervalProp) && intervalProp > 0 ? Math.max(intervalProp, 200) : 2200
  const [step, setStep] = useState(0)
  const [started, setStarted] = useState(() => Date.now())
  const [seconds, setSeconds] = useState<number | null>(null)

  // Read the clock in the same render that turns done on – and restart it when work starts again
  const elapsed = seconds ?? Math.max(1, Math.round((Date.now() - started) / 1000))
  if (done && seconds === null) setSeconds(elapsed)
  if (!done && seconds !== null) {
    setSeconds(null)
    setStarted(Date.now())
    setStep(0)
  }

  // Advance through the phases on a timer – unless the phase is controlled
  useEffect(() => {
    if (done || (phase !== undefined && Number.isFinite(phase)) || phases.length < 2) return
    const id = window.setInterval(() => {
      setStep((s) => (s + 1 < phases.length ? s + 1 : loop ? 0 : s))
    }, interval)
    return () => window.clearInterval(id)
  }, [done, phase, phases.length, interval, loop])

  const wanted = phase !== undefined && Number.isFinite(phase) ? Math.floor(phase) : step
  const index = Math.min(Math.max(wanted, 0), Math.max(phases.length - 1, 0))
  const label = String((done ? (typeof doneLabel === 'function' ? doneLabel(elapsed) : doneLabel) : phases[index]) ?? '')

  // The label on screen and the one rolling out – swapped during render so both animate in the same frame
  const [shown, setShown] = useState({ key: 0, text: label })
  const [leaving, setLeaving] = useState<{ key: number; text: string } | null>(null)
  if (label !== shown.text) {
    setLeaving(shown)
    setShown({ key: shown.key + 1, text: label })
  }

  // The text box takes the width of the incoming label, so the pill glides to its new size
  const root = useRef<HTMLSpanElement>(null)
  const box = useRef<HTMLSpanElement>(null)
  const current = useRef<HTMLSpanElement>(null)
  const measured = useRef(false)
  // Width of the label, capped by the room next to the spinner – a label that doesn't fit ends in "…"
  const fit = useRef(() => {})
  fit.current = () => {
    const r = root.current
    const b = box.current
    const c = current.current
    if (!r || !b || !c) return
    // Fixed thinking copy sizes itself in normal flow, including after iOS swaps fonts.
    if (r.classList.contains('ln-thinking-pulse')) return
    r.removeAttribute('data-cut')
    // Use layout pixels: getBoundingClientRect includes the entering message's scale.
    const full = c.scrollWidth + 2
    // Let the box ask for its full width without a transition. A parent that wraps around the pill grows with it;
    // a parent that is really too narrow caps the box in layout, and that used width is the room the label can keep.
    const was = { width: b.style.width, transition: b.style.transition }
    b.style.transition = 'none'
    b.style.width = `${full}px`
    const used = b.offsetWidth
    b.style.width = was.width
    b.getBoundingClientRect()
    b.style.transition = was.transition
    // Without a real layout (SSR/test DOM, display:none) keep natural width; never crop because room reads as 0.
    const cut = used > 0 && used < full
    r.toggleAttribute('data-cut', cut)
    b.style.width = `${cut ? used : full}px`
  }
  useBrowserLayoutEffect(() => {
    const b = box.current
    if (!b) return
    if (!measured.current) b.style.transition = 'none'
    fit.current()
    if (!measured.current) {
      b.getBoundingClientRect()
      b.style.transition = ''
      measured.current = true
    }
  }, [shown.key])
  // A container that narrows or widens gets the label fitted again
  useEffect(() => {
    const parent = root.current?.parentElement
    if (!parent || root.current?.classList.contains('ln-thinking-pulse') || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => fit.current())
    ro.observe(parent)
    return () => ro.disconnect()
  }, [])

  return (
    <span
      ref={root}
      className={['ui-tlc', className].filter(Boolean).join(' ')}
      data-size={size}
      data-variant={variant}
      data-done={done || undefined}
      role="status"
      aria-live="polite"
    >
      <span className="ui-tlc__icon" aria-hidden="true">
        <svg className="ui-tlc__spinner" viewBox="0 0 16 16">
          {RAYS.map((i) => (
            <line
              key={i}
              x1="8"
              y1="1.75"
              x2="8"
              y2="4.75"
              transform={`rotate(${i * 45} 8 8)`}
              style={{ animationDelay: `${(i - 8) * 100}ms` }}
            />
          ))}
        </svg>
        <svg className="ui-tlc__check" viewBox="0 0 16 16">
          <path d="M3.5 8.4 6.6 11.3 12.5 4.9" pathLength={1} />
        </svg>
      </span>

      <span ref={box} className="ui-tlc__text">
        {leaving && (
          <span
            key={leaving.key}
            className="ui-tlc__label ui-tlc__label--out"
            aria-hidden="true"
            dir="auto"
            onAnimationEnd={() => setLeaving(null)}
          >
            {leaving.text}
          </span>
        )}
        <span
          key={shown.key}
          ref={current}
          className={['ui-tlc__label', shown.key > 0 && 'ui-tlc__label--in', !done && 'ui-tlc__shine'].filter(Boolean).join(' ')}
          data-text={shown.text}
          title={shown.text}
          dir="auto"
        >
          {shown.text}
        </span>
      </span>
    </span>
  )
}

/** Working rows use the same quiet transcript line as terminal events. */
export function RunningActivity({ label, className, stopping = false, runId, onStop, children, leading, phaseHint }: {
  label: string
  phaseHint?: ReactNode
  className?: string
  stopping?: boolean
  runId?: string
  onStop?(): void
  children?: ReactNode
  /** Far-left identity mark shown outside the disclosure toggle. */
  leading?: ReactNode
}) {
  return (
    <p
      className={['ln-running-status', className].filter(Boolean).join(' ')}
      data-state={stopping ? 'stopping' : 'working'}
      data-run-id={runId}
      aria-busy="true"
    >
      {leading}
      {label && (leading
        ? <span className="ln-activity-shimmer" role="status" aria-live="polite" data-text={label}>{label}{phaseHint}</span>
        : <ThinkingLoader size="sm" variant="plain" phases={[label]}/>)}
      {children}
      {onStop && <button
        type="button"
        className="ln-action is-danger"
        data-testid="stop-current-run"
        data-run-id={runId}
        aria-label={uiAttribute("停止本次运行")}
        disabled={stopping}
        onClick={onStop}
      >{stopping ? uiAttribute('正在停止…') : uiAttribute('停止')}</button>}
    </p>
  )
}

/**
 * Mikka `components/workspace/issue-thread-panel.tsx:507-518` 的 activityLine：
 * 「工作了 2 分 3 秒」/「工作了 2 分 3 秒 · 失败」/「工作了 2 分 3 秒 · 已停止」
 * （文案表 `messages/zh-CN.json:4974-4982`）。时长口径与 zh-CN 的
 * `activityLine.seconds/minutes/minutesOnly/hours` 一致，因此直接复用本仓已有的
 * `formatExecutionDuration`，不再抄一份 `took()`。
 */
export function runActivitySummary(
  run: Pick<AgentRunView, 'status' | 'startedAt' | 'createdAt' | 'endedAt'>,
  now: string = new Date().toISOString()
): string {
  // A terminal run without an authoritative end time has no duration: never let it grow with `now`.
  if (!run.endedAt && ['succeeded', 'failed', 'cancelled'].includes(run.status)) {
    return runEventStatusLabel(run.status)
  }
  const worked = uiAttribute('工作了 {0}', formatExecutionDuration(run.startedAt ?? run.createdAt, run.endedAt ?? now))
  if (run.status === 'failed') return [worked, uiAttribute('失败')].join(' · ')
  if (run.status === 'cancelled') return [worked, uiAttribute('已停止')].join(' · ')
  return worked
}

// Activity summary and disclosure adapted from RokBot TaskCapsule.tsx and BotActivityRow.tsx (MIT).
// Copyright (c) 2026 rokbot contributors; see THIRD_PARTY_NOTICES.md.
type RunProgressBlocker = 'approval' | 'question'
type RunProgressState = { kind: RunProgressKind; label: string; blocker: RunProgressBlocker | null }

/** waitingRuns may be the approval+question union; approval wins so a run is never double-counted as a question. */
function runBlocker(run: AgentRunView, waitingRuns: ReadonlySet<string>, pendingApprovalRunIds: readonly string[]): RunProgressBlocker | null {
  if (pendingApprovalRunIds.includes(run.id) || run.waitReason === 'approval') return 'approval'
  if (waitingRuns.has(run.id) || run.waitReason === 'user_input') return 'question'
  return null
}

/** One projection owns both the active filter and the state, so callers never classify a run twice. */
function runProgressState(run: AgentRunView, waitingRuns: ReadonlySet<string>, pendingApprovalRunIds: readonly string[], stoppingRunIds: readonly string[]): RunProgressState | null {
  if (run.status !== 'queued' && run.status !== 'running' && run.status !== 'waiting') return null
  const blocker = runBlocker(run, waitingRuns, pendingApprovalRunIds)
  // A requested stop stays visible on its own row; blockers still forbid offering a new stop.
  if (stoppingRunIds.includes(run.id) || run.cancelRequestedAt != null) return { kind: 'stopping', label: uiAttribute('正在停止…'), blocker }
  if (blocker === 'approval') return { kind: 'approval', label: uiAttribute('等待审批'), blocker }
  if (blocker === 'question') return { kind: 'question', label: uiAttribute('等你回答'), blocker }
  if (run.status === 'queued') return { kind: 'queued', label: uiAttribute('排队中'), blocker }
  if (run.status === 'running') return { kind: 'running', label: uiAttribute('执行中'), blocker }
  return { kind: 'waiting', label: uiAttribute('等待处理'), blocker }
}

export type RunProgressSource = {
  runs: readonly AgentRunView[]
  nameFor: (agentId: string) => string
  waitingRuns: ReadonlySet<string>
  pendingApprovalRunIds: readonly string[]
  stoppingRunIds: readonly string[]
  onStopRun?: (run: AgentRunView) => void
}

/** Header and transcript share exactly the same eligibility, including pending stops and blockers. */
export function runProgressRows({ runs, nameFor, waitingRuns, pendingApprovalRunIds, stoppingRunIds }: RunProgressSource) {
  return runs.flatMap(run => {
    const state = runProgressState(run, waitingRuns, pendingApprovalRunIds, stoppingRunIds)
    return state ? [{ run, name: nameFor(run.agentId) || uiAttribute('助手'), state, canStop: state.blocker === null }] : []
  })
}

export type RunProgressProps = RunProgressSource & {
  expanded: boolean
  onExpandedChange: (value: boolean) => void
  questionHint?: boolean
  leadAgent?: AgentProfile | null
  livingState?: BotLivingState
}

const RUN_PHASES = [
  { zh: '正在理清思路…', en: 'Thinking it through…' },
  { zh: '正在拆解步骤…', en: 'Breaking down the steps…' },
  { zh: '正在核对细节…', en: 'Checking details…' }
]

/** Keep the first paint and the live-region name stable. Stop rotating once real steps are available. */
function RunPhaseHint({ toolCount }: { toolCount?: number | null }) {
  const en = useInterfaceLanguage() === 'en'
  const [phase, setPhase] = useState(-1)
  const showStep = phase >= 0 && typeof toolCount === 'number' && Number.isSafeInteger(toolCount) && toolCount > 0
  useEffect(() => {
    if (showStep) return
    const timer = window.setInterval(() => setPhase(index => (index + 1) % RUN_PHASES.length), 3200)
    return () => window.clearInterval(timer)
  }, [showStep])
  if (phase < 0) return null
  const hint = showStep ? (en ? `Working on step ${toolCount}…` : `正在推进第 ${toolCount} 步…`) : RUN_PHASES[phase][en ? 'en' : 'zh']
  return <span aria-hidden="true"> · {hint}</span>
}

export function RunProgress({ onStopRun, expanded, onExpandedChange, questionHint = false, leadAgent = null, livingState, ...source }: RunProgressProps) {
  const panelId = useId()
  const rows = runProgressRows(source)
  if (!rows.length) return null
  const single = rows.length === 1 ? rows[0] : null
  const counts = { stopping: 0, approval: 0, question: 0, queued: 0, running: 0, waiting: 0 }
  const runningAssistants = new Set<string>()
  // A stop may still be waiting for an answer or approval.
  let approvalBlocked = 0, questionBlocked = 0
  for (const { run, state } of rows) {
    counts[state.kind]++
    if (state.kind === 'running') runningAssistants.add(run.agentId)
    if (state.blocker === 'approval') approvalBlocked++
    if (state.blocker === 'question') questionBlocked++
  }
  const realBlockers = approvalBlocked > 0 || questionBlocked > 0
  const blockers = [
    approvalBlocked && uiAttribute('{0} 项等待审批', approvalBlocked),
    questionBlocked && uiAttribute('{0} 项等你回答', questionBlocked),
    counts.stopping && uiAttribute('{0} 项正在停止', counts.stopping)
  ].filter(Boolean)
  const headline = blockers.join(' · ') || (counts.queued ? uiAttribute('{0} 项排队中', counts.queued)
    : counts.running ? uiAttribute('{0} 项正在处理', counts.running)
    : uiAttribute('{0} 项等待处理', rows.length))
  // Distinct assistants in stable first-seen order; tool updates never change the team.
  const assistants = new Set(rows.map(row => row.run.agentId)).size
  const teamPrefix = assistants > 1 ? uiAttribute('{0} 位助手', assistants) + ' · ' : ''
  const allSame = Math.max(...Object.values(counts)) === rows.length
  const label = single
    ? (single.state.kind === 'stopping' ? uiAttribute('{0} · 正在停止…', single.name)
      : single.state.kind === 'question' ? uiAttribute('{0} · 等你回答', single.name)
      : single.state.kind === 'running' ? uiAttribute('{0}正在处理', single.name)
      : [single.name, single.state.label].join(' · '))
    : teamPrefix + (realBlockers || allSame ? headline : uiAttribute('共 {0} 项 · {1}', rows.length, headline))
  const toggleText = single
    ? expanded ? uiAttribute('收起进度') : questionHint ? uiAttribute('查看当前进度') : uiAttribute('查看进度')
    : label
  return <div>
    <RunningActivity leading={<Avatar agent={leadAgent} size={26}
      livingState={livingState ?? (realBlockers ? 'blocked' : counts.queued && !counts.running ? 'spawning' : 'working')}
      showPendingDot={realBlockers || livingState === 'blocked' || livingState === 'waiting'} idleAnimated pokeable/>}
      phaseHint={single?.state.kind === 'running' && <RunPhaseHint key={`${single.run.id}:${single.run.executionEpoch}`} toolCount={single.run.executionToolCount}/>}
      label={single ? label : ''} stopping={single?.state.kind === 'stopping'} runId={single?.run.id}
      onStop={single && onStopRun && single.canStop ? () => onStopRun(single.run) : undefined}>
      <button type="button" className="ln-action" data-testid="run-progress-toggle" aria-expanded={expanded} aria-controls={panelId} onClick={() => onExpandedChange(!expanded)}>
        <Icon name={expanded ? 'up' : 'down'} size={14}/>
        {single ? <span>{toggleText}</span> : <span className="ln-activity-shimmer" data-text={toggleText}>{toggleText}</span>}
      </button>
    </RunningActivity>
    <div className="ln-run-progress-body" data-open={expanded} inert={!expanded}>
      <div id={panelId} className="ln-run-progress-inner" hidden={!expanded}>
        {expanded && !single && <p className="ln-run-meta" data-testid="run-progress-summary">{formatRunProgressSummary(counts, runningAssistants.size)}</p>}
        {expanded && <ul className="ln-run-list">
          {rows.map(({ run, name, state, canStop }) => {
            const summary = run.inputSummary?.trim()
            const toolCount = typeof run.executionToolCount === 'number' && Number.isSafeInteger(run.executionToolCount) && run.executionToolCount >= 0 ? run.executionToolCount : null
            return <li key={run.id} className="ln-run-task" data-run-id={run.id} data-state={run.status}>
              <div className="ln-run-line"><strong>{name}</strong><span className="ln-run-badge">{state.label}</span></div>
              {summary && <p className="ln-run-meta">{summary}</p>}
              {(toolCount !== null || run.startedAt) && <p className="ln-run-meta">
                {toolCount !== null && <>{uiAttribute('工具 {0} 项', toolCount)}{run.startedAt && ' · '}</>}
                {run.startedAt && runActivitySummary(run)}
              </p>}
              {!single && onStopRun && canStop && <button type="button" className="ln-action is-danger" data-run-id={run.id} aria-label={uiAttribute('停止：{0}', name)} disabled={state.kind === 'stopping'} onClick={() => onStopRun(run)}>{state.kind === 'stopping' ? uiAttribute('正在停止…') : uiAttribute('停止')}</button>}
            </li>
          })}
        </ul>}
      </div>
    </div>
  </div>
}

/** A successful reply is itself the completion marker. Never infer a match from agent or time. */
export function showRunEvent(run: Pick<AgentRunView, 'id' | 'status'>, replied: ReadonlySet<string>): boolean {
  return run.status !== 'succeeded' || !replied.has(run.id)
}

/** Mikka `chat-event-line.tsx:15-29` 的 runFinished：一行灰字事件，不说模型内部细节。 */
export function runEventStatusLabel(status: AgentRunView['status']): string {
  if (status === 'succeeded') return uiAttribute('运行完成')
  if (status === 'failed') return uiAttribute('运行失败')
  if (status === 'cancelled') return uiAttribute('已停止')
  return uiAttribute('运行状态变化')
}

export function RunEventLine({ run, agentName, onJump }: {
  run: Pick<AgentRunView, 'id' | 'status' | 'anchorMessageId'>
  agentName: string
  onJump?(anchorMessageId: string): void
}) {
  const label = runEventStatusLabel(run.status)
  const text = `${agentName} · ${label}`
  const anchorMessageId = run.anchorMessageId
  const jump = onJump && anchorMessageId ? () => onJump(anchorMessageId) : undefined
  return (
    <p className="ln-run-event-line" data-event-line="runFinished" data-state={run.status} data-run-id={run.id}>
      {jump
        ? <button type="button" className="ln-run-event-chip" aria-label={uiAttribute('{0}，跳到触发消息', text)} title={uiAttribute('跳到触发消息')} onClick={jump}>{agentName}</button>
        : <span className="ln-run-event-chip">{agentName}</span>}
      <span>{label}</span>
    </p>
  )
}

/** 终止之后的 run 在 transcript 末尾留的一行状态（不是弹窗、不是活动列表里的两个字）。 */
export function RunActivityLine({ run, now }: {
  run: Pick<AgentRunView, 'id' | 'status' | 'startedAt' | 'createdAt' | 'endedAt'>
  now?: string
}) {
  return (
    <p className="ln-run-activity" data-state={run.status} data-run-id={run.id}>
      <span role="status">{runActivitySummary(run, now)}</span>
    </p>
  )
}

/**
 * 「会话活动」弹窗搬 Mikka `messages/zh-CN.json:4974-4982`：不是「名字 + 两个字」，
 * 而是「工作了 2 分 3 秒 · 失败」+ 人话原因 + 重试入口（弹窗只列当前对话的 run，
 * 所以「点进对话」就是它本来的位置）。状态短词取共享的 `agentRunPresentation()`，
 * 不再在弹窗里另维护一张 status→中文 的表。
 */
export function RunActivityHistory({ runs, agents, sending = false, onRetry }: {
  runs: readonly AgentRunView[]
  agents: readonly { agentId: string; displayName: string }[]
  sending?: boolean
  onRetry?(): void
}) {
  if (!runs.length) return <Empty className="ln-empty--inline">
    <EmptyHeader><EmptyMedia variant="icon"><Icon name="clock" size={18}/></EmptyMedia><EmptyTitle>{uiAttribute('当前对话暂无执行活动')}</EmptyTitle><EmptyDescription>{uiAttribute('发出消息后，这里会留下去过的运行和它们结束在哪一步。')}</EmptyDescription></EmptyHeader>
  </Empty>
  return <>{runs.slice().reverse().map(run => {
    const presentation = agentRunPresentation(run)
    const terminal = ['succeeded', 'failed', 'cancelled'].includes(run.status)
    const reason = run.status === 'failed' && run.failure ? runtimeFailureMessage(run.failure) : null
    return <div className="ln-activity-row" key={run.id} data-state={run.status} data-run-id={run.id}>
      <span className="ln-activity-who"><strong>{agents.find(agent => agent.agentId === run.agentId)?.displayName || uiAttribute('助手')}</strong>{reason && <small>{reason}</small>}</span>
      <span className="ln-activity-state">{terminal ? runActivitySummary(run) : presentation.label}</span>
      {run.status === 'failed' && onRetry && (() => { const ux = manualRetryUx(run, runs); return ux !== 'hidden' && <button type="button" className="ln-action" disabled={sending || ux === 'automatic'} title={ux === 'automatic' ? uiAttribute('自动重试最多 3 次，全部失败后才需要手动重试。') : uiAttribute('重试前先检查已有成果，不重复外部操作。')} onClick={onRetry}>{sending ? uiAttribute('正在重试…') : ux === 'automatic' ? uiAttribute('自动重试中') : uiAttribute('重试')}</button> })()}
    </div>
  })}</>
}
