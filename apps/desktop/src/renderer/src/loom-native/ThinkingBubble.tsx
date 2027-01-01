// 来源 pibot@6741737 web/src/Host.tsx:6161-6163；折叠口径保留 Mikka
// reference/mikka-current/components/ai-elements/reasoning.tsx:72-113 的生命周期：默认收起、
// 记录本次思考时长、用户可随时再点开；运行中也不自动展开正文。
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { AgentProfile } from './types'
import type { ChatThinkingEntry } from './thinking-projection'
import { Avatar } from './Avatar'
import { ThinkingLoader } from './RunningActivity'
import { UiText, uiAttribute } from '../interface-language'
import './thinking.css'

/**
 * 展开/收起的唯一口径：**运行中与收尾都默认收起**，只有用户自己点过才展开。
 *
 * `choice` 是用户自己点过之后的选择（null = 没点过）。阶段切换（运行中 → 收尾）由
 * `ThinkingBubble` 把 `choice` 清回 null，于是回到默认收起；收尾之后用户再点开，
 * `choice` 就一直是 true，不会被下一帧的默认值顶回去。
 * 纯函数，测试与渲染共用同一口径（不写第二套判断）。
 */
export function thinkingBubbleOpen(choice: boolean | null, _live: boolean): boolean {
  return choice ?? false
}

/** ISO 时间戳 → 毫秒；缺失或解析不了就当「数据没有时间戳」，绝不拿 0 兜底伪造一个起点。 */
function thinkingStartedAtMs(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** 同一锚点多条思考合并成一块时的分隔行：纯文本换行，由 `<pre>` 原样显示。 */
const THINKING_ENTRY_SEPARATOR = '\n\n───\n\n'

/** 多条证据合并时取最早的有效时间戳；缺失/非法的不参与，不拿 0 兜底。 */
function earliestThinkingStartedAt(entries: readonly ChatThinkingEntry[]): string | null {
  let earliest: string | null = null
  let earliestMs: number | null = null
  for (const entry of entries) {
    const ms = thinkingStartedAtMs(entry.occurredAt)
    if (ms === null) continue
    if (earliestMs === null || ms < earliestMs) {
      earliest = entry.occurredAt
      earliestMs = ms
    }
  }
  return earliest
}

/** 一块思考的摘要里除正文之外的全部事实；缺省即历史数据（旧快照/直接调用）。 */
export type ThinkingBubbleFacts = {
  /** run 仍在运行：显示「思考中…」脉冲；用户展开正文时跟着最新正文滚动。 */
  live?: boolean
  /**
   * 这一块最早的有效证据 ISO 时间（多条合并时取最早的有效 `ChatThinkingEntry.occurredAt`）。
   * 有它就从那一刻开始计时；没有就从第一次运行中渲染开始计时。历史快照（一挂载就已收尾）没有
   * 可信起点，时长按未知处理。
   */
  startedAt?: string | null
}

/**
 * 思考块：一行 `<button aria-expanded>` 摘要 + 折叠体里的纯 `<pre>` 正文。
 *
 * 状态机沿用 Mikka `Reasoning` 的生命周期，但默认收起：运行中显示 `思考中…` 脉冲且正文收起；
 * 收尾时再自动折叠一次，摘要变成 `已思考 {n} 秒`（时长未知时只写 `已思考`）；用户点按钮可以展开
 * 真实已脱敏正文，之后的刷新/重渲染不会把它收回，只有下一次运行阶段开始才回到「收起」默认。
 *
 * 正文是纯 `<pre>` 文本节点：Core 已遮蔽过的正文原样交给浏览器转义显示，这里不解析 markdown、
 * 不 `dangerouslySetInnerHTML`、不做任何正则改写。没有正文就返回 `null`，不画空壳。
 *
 * 截断（`AgentRunExecutionEvidenceView.isTruncated`）只在折叠体内多一行**只读小字**，不给
 * 「查看完整内容」之类可点承诺（Core 正在去掉按需读取完整证据的预览后缀）。
 */
export function ThinkingBubble({ text, truncated = false, live = false, startedAt = null }: {
  text: string
  truncated?: boolean
} & ThinkingBubbleFacts) {
  // hooks 一律无条件调用：正文为空只是「不画」，不能把 hook 顺序搭上去。
  const [choice, setChoice] = useState<boolean | null>(null)
  const [liveSeen, setLiveSeen] = useState(live)
  // 运行中的起点：优先用证据时间戳，其次第一次渲染的墙钟；收尾后不再改写。
  const [startedAtMs, setStartedAtMs] = useState<number | null>(() => live ? thinkingStartedAtMs(startedAt) ?? Date.now() : null)
  const [durationSeconds, setDurationSeconds] = useState<number | null>(null)
  const bodyId = useId()
  const body = useRef<HTMLPreElement>(null)
  // 阶段切换（运行中 → 收尾）：回到该阶段默认（收尾折叠 = 自动收起一次），并结算本次思考时长；
  // 下一次运行阶段开始则清掉上一轮的时长与手动选择，重新开始计时（仍默认收起）。
  if (liveSeen !== live) {
    setLiveSeen(live)
    setChoice(null)
    if (live) {
      setStartedAtMs(thinkingStartedAtMs(startedAt) ?? Date.now())
      setDurationSeconds(null)
    } else if (startedAtMs !== null) {
      setDurationSeconds(Math.max(0, Math.ceil((Date.now() - startedAtMs) / 1000)))
    }
  }
  const open = thinkingBubbleOpen(choice, live)
  // 运行中始终跟着最新一行：正文变长就滚到底，不需要用户手动追。
  useEffect(() => {
    const element = body.current
    if (!element || !live || !open) return
    element.scrollTop = element.scrollHeight
  }, [text, live, open])
  if (typeof text !== 'string' || text.trim() === '') return null
  const title = live
    ? null
    : durationSeconds === null
      ? <span className="ln-thinking-title"><UiText zh={"已思考"}/></span>
      : <span className="ln-thinking-title">{uiAttribute('已思考 {0} 秒', durationSeconds)}</span>
  return <div className="ln-thinking-bubble" data-slot="thinking-bubble" data-state={live ? 'thinking' : 'done'}>
    <button type="button" className="ln-thinking-toggle" aria-expanded={open} aria-controls={bodyId}
      title={open ? uiAttribute('收起思考过程') : uiAttribute('展开思考过程')} onClick={() => setChoice(!open)}>
      <span className="ln-thinking-chevron" aria-hidden="true"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" focusable="false"><path d="m4 6 4 4 4-4"/></svg></span>
      {live && <ThinkingLoader className="ln-thinking-pulse" size="sm" variant="plain" phases={[uiAttribute('思考中…')]}/>}
      {title}
    </button>
    <div className="ln-thinking-body" id={bodyId} hidden={!open} data-open={open ? 'true' : 'false'}>
      <div className="ln-collapse-inner">
        <pre ref={body}>{text}</pre>
        {truncated && <p className="ln-thinking-truncated"><UiText zh={"内容已按上限截断"}/></p>}
      </div>
    </div>
  </div>
}

/**
 * 一个 run（一个 entries 锚点）的全部思考块，合并成**至多一块**折叠气泡。
 *
 * 投影已按稳定 id 去重、按 sequence 排序；这里仍按 sequence 兜底排序，把多条正文按顺序用
 * `\n\n───\n\n` 拼成一块纯文本（空/缺失正文原样保留，不裁剪、不丢段），由同一个按钮展开。
 * React key 固定取序列第一条的稳定 `entry.key`：后续快照追加条目不会重挂载，用户的展开选择与
 * 计时状态不会被重置；刷新 / 重复快照 / 历史回读也不会多出一个节点。
 *
 * 汇总事实：`truncated` 任一条为 true 即显示截断小字；`startedAt` 取最早的有效 `occurredAt`；
 * `live` 整块透传：运行中显示 `思考中…` 脉冲，收尾后折叠成 `已思考 {n} 秒`。`runDuration` 仍保留在
 * 调用方签名里（ConversationView 继续传），但摘要不再报 run 耗时——这里的时长只来自思考块自己的
 * 起点，不把 run 时长说成思考时长。
 */
export function ThinkingBubbles({ entries, live = false }: {
  entries?: readonly ChatThinkingEntry[] | null
  live?: boolean
  /** 既有调用方兼容字段；摘要不再展示 run 耗时（见上）。 */
  runDuration?: string | null
}) {
  const merged = useMemo(() => {
    if (!entries?.length) return null
    if (entries.length === 1) return entries[0]
    if (!entries.some(entry => entry.text?.trim())) return null
    const ordered = [...entries].sort((a, b) => a.sequence - b.sequence || a.key.localeCompare(b.key))
    return {
      key: ordered[0].key,
      text: ordered.map(entry => entry.text).join(THINKING_ENTRY_SEPARATOR),
      truncated: entries.some(entry => entry.truncated),
      occurredAt: earliestThinkingStartedAt(ordered)
    }
  }, [entries])
  return merged && <ThinkingBubble key={merged.key} text={merged.text} truncated={merged.truncated}
    live={live} startedAt={merged.occurredAt}/>
}

/**
 * 「回复还没落地」时的临时承载：思考块与工具行都属于助手消息，消息还没出现（运行中尚无回复、
 * 回复被撤回/不在当前窗口）就先套**同款助手气泡壳**——`article.ln-message.is-assistant` + 与消息
 * 一致作者行（群聊 `snapshot.members.length > 1` 才带头像/名字）+ `.ln-message-content`。
 *
 * `children` 是这一次 run 的工具行（`RunChatActivity`）：壳里的思考块与消息内分支走同一个
 * `ThinkingBubbles`（一个锚点至多一块）；思考块和工具行都没有就返回 `null`，不画空壳。
 *
 * **不伪造消息操作行**：没有复制按钮、没有时间戳、没有 `data-message-id`——它不是消息，只是
 * 借了消息的外观占位；回复落地后调用方改走消息内分支，这个壳自然消失。
 */
export function ThinkingShell({ runId, entries, agent = null, authorName, showAuthor, live = false, children = null }: {
  runId: string
  entries?: readonly ChatThinkingEntry[] | null
  agent?: AgentProfile | null
  authorName: string
  showAuthor: boolean
  live?: boolean
  /** 既有调用方兼容字段；现场时长由合并后的唯一思考块自己结算。 */
  runDuration?: string | null
  children?: ReactNode
}) {
  const hasEntries = Boolean(entries && entries.length > 0)
  if (!hasEntries && !children) return null
  return <article className="ln-message is-assistant" data-slot="thinking-shell" data-thinking-run-id={runId}>
    <span className="ln-message-avatar" aria-hidden="true"><Avatar agent={agent} name={authorName} size={28}/></span>
    <div className="ln-message-body">
      {showAuthor && <div className="ln-message-header ln-message-author"><span>{authorName}</span></div>}
      <div className="ln-message-content ln-message-with-thinking">
        {hasEntries && <ThinkingBubbles entries={entries} live={live}/>}
        {children}
      </div>
    </div>
  </article>
}
