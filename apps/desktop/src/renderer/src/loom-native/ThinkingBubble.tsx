// 来源 pibot@6741737 web/src/Host.tsx:6161-6163（原生 details/summary，无 open 属性）
import { useEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react'
import type { AgentProfile } from './types'
import type { ChatThinkingEntry } from './thinking-projection'
import { Avatar } from './Avatar'
import { ThinkingLoader } from './RunningActivity'
import './thinking.css'

/**
 * 自动展开/收起的唯一口径：**这一块还在写**时默认展开，run 收尾后默认收起。
 *
 * `choice` 是用户自己点过之后的选择（null = 没点过）。阶段切换（运行中 → 收尾）由
 * `ThinkingBubble` 把 `choice` 清回 null，于是回到该阶段的默认：运行中展开、收尾折叠。
 * 收尾之后用户再点开，`choice` 就一直是 true，不会被下一帧的默认值顶回去。
 * 纯函数，测试与渲染共用同一口径（不写第二套判断）。
 */
export function thinkingBubbleOpen(choice: boolean | null, live: boolean): boolean {
  return choice ?? live
}

/** 一块思考的 summary 里除正文之外的全部事实；缺省即历史数据（旧快照/直接调用）。 */
export type ThinkingBubbleFacts = {
  /** 该块在同一次 run 的思考块里的序号（1 起）。 */
  index?: number
  /** 同一次 run 的思考块总数。 */
  total?: number
  /** run 仍在运行：自动展开并显示状态脉冲。 */
  live?: boolean
  /**
   * 这一次 run 的**真实**耗时（已由调用方用既有 `formatExecutionDuration` 格式化）。
   * 只在收尾后展示，并且明确标注「运行耗时」——思考块本身没有独立计时，
   * 这里绝不把 run 时长说成思考时长。
   */
  runDuration?: string | null
}

/**
 * 一块正文的字数：按**码位**（code point）数，不是 UTF-16 长度。
 * 代理对（如 emoji、扩展区汉字）算一个字，与用户看到的字一致；纯函数，换行/空白照字算。
 */
export function thinkingCharCount(text: string): number {
  return typeof text === 'string' ? Array.from(text).length : 0
}

/**
 * 思考块：原生 `<details>` + `<summary>` + `<pre>`。
 *
 * 正文是纯 `<pre>` 文本节点：Core 已遮蔽过的正文原样交给浏览器转义显示，这里不解析
 * markdown、不 `dangerouslySetInnerHTML`、不做任何正则改写。没有正文就返回 `null`，
 * 不画空壳（气泡只在真有思考块时出现）。summary 文案与 loom-native 其它硬编码中文一致，
 * 不走 locales（英文词表由 en.json 管，本文件不新增 key）。
 *
 * 运行中：`open` 由 `thinkingBubbleOpen` 决定为展开，summary 前面是既有 `ThinkingLoader`
 * 状态脉冲（它自带内联样式，因此不需要新 CSS 文件），正文 `pre` 跟着最新一行滚到底。
 * 收尾：自动折叠，summary 仍是可点开的那一行，并带上段数、**字数**与**运行耗时**。
 * 字数按码位数（`thinkingCharCount`），耗时只报这一次 run 的真实耗时并写明「运行耗时」。
 *
 * 截断（`AgentRunExecutionEvidenceView.isTruncated`）只在折叠体内多一行**只读小字**，
 * 不给「查看完整内容」之类可点承诺（Core 正在去掉按需读取完整证据的预览后缀）。
 */
export function ThinkingBubble({ text, truncated = false, index, total, live = false, runDuration = null }: {
  text: string
  truncated?: boolean
} & ThinkingBubbleFacts) {
  // hooks 一律无条件调用：正文为空只是「不画」，不能把 hook 顺序搭上去。
  const [choice, setChoice] = useState<boolean | null>(null)
  const [liveSeen, setLiveSeen] = useState(live)
  const body = useRef<HTMLPreElement>(null)
  // 阶段切换（运行中 → 收尾）就把用户的手动选择清掉，回到这个阶段的默认（展开 / 折叠）。
  if (liveSeen !== live) {
    setLiveSeen(live)
    setChoice(null)
  }
  const open = thinkingBubbleOpen(choice, live)
  // 阶段切换（运行中 → 收尾）就把用户的手动选择清掉，回到这个阶段的默认（展开 / 折叠）。
  // `onToggle` 只收「与本次渲染的 open 不一致」的那一次：浏览器对脚本改 open 属性也会补一发
  // toggle（回响），那发的 DOM 状态与我们刚渲染的值一致，不该被当成用户操作把选择改掉。
  const onToggle = (event: SyntheticEvent<HTMLDetailsElement>): void => {
    if (event.target !== event.currentTarget) return
    if (event.currentTarget.open === open) return
    setChoice(event.currentTarget.open)
  }
  // 运行中始终跟着最新一行：正文变长就滚到底，不需要用户手动追。
  useEffect(() => {
    const element = body.current
    if (!element || !live) return
    element.scrollTop = element.scrollHeight
  }, [text, live])
  if (typeof text !== 'string' || text.trim() === '') return null
  const hasCount = typeof index === 'number' && Number.isFinite(index)
    && typeof total === 'number' && Number.isFinite(total) && total > 0
  const chars = thinkingCharCount(text)
  return <details className="ln-thinking-bubble" data-slot="thinking-bubble" data-state={live ? 'thinking' : 'done'}
    open={open} onToggle={onToggle}>
    <summary>
      {live && <ThinkingLoader className="ln-thinking-pulse" size="sm" variant="plain" phases={['思考中…']}/>}
      <span className="ln-thinking-title">思考过程</span>
      {hasCount && <span className="ln-thinking-count">· 第 {index}/{total} 段</span>}
      <span className="ln-thinking-chars">· {chars} 字</span>
      {!live && runDuration && <span className="ln-thinking-elapsed">· 运行耗时 {runDuration}</span>}
    </summary>
    <pre ref={body}>{text}</pre>
    {truncated && <p className="ln-thinking-truncated">内容已按上限截断</p>}
  </details>
}

/**
 * 一个 run 的全部思考块。投影已按稳定 id 去重、按 sequence 排序，这里只照序渲染；
 * React key 用投影给的稳定 key，刷新 / 重复快照 / 历史回读都不会多出一个节点。
 *
 * `live` 是「这个 run 还在运行」，逐块透传：同一次 run 的每个块都显示段数（第 i/N 段），
 * 收尾后每块都折叠并共用同一个 run 耗时（不假装是思考时长）。
 */
export function ThinkingBubbles({ entries, live = false, runDuration = null }: {
  entries?: readonly ChatThinkingEntry[] | null
  live?: boolean
  runDuration?: string | null
}) {
  if (!entries || entries.length === 0) return null
  return <>{entries.map((entry, index) => <ThinkingBubble key={entry.key} text={entry.text} truncated={entry.truncated}
    index={index + 1} total={entries.length} live={live} runDuration={runDuration}/>)}</>
}

/**
 * 「回复还没落地」时的临时承载：思考块与工具行都属于助手消息，消息还没出现（运行中尚无回复、
 * 回复被撤回/不在当前窗口）就先套**同款助手气泡壳**——`article.ln-message.is-assistant` + 与消息
 * 一致作者行（群聊 `snapshot.members.length > 1` 才带头像/名字）+ `.ln-message-content`。
 *
 * `children` 是这一次 run 的工具行（`RunChatActivity`）：壳里只有思考块时行为与以前完全一致；
 * 思考块和工具行都没有就返回 `null`，不画空壳。
 *
 * **不伪造消息操作行**：没有复制按钮、没有时间戳、没有 `data-message-id`——它不是消息，只是
 * 借了消息的外观占位；回复落地后调用方改走消息内分支，这个壳自然消失。
 */
export function ThinkingShell({ runId, entries, agent = null, authorName, showAuthor, live = false, runDuration = null, children = null }: {
  runId: string
  entries?: readonly ChatThinkingEntry[] | null
  agent?: AgentProfile | null
  authorName: string
  showAuthor: boolean
  live?: boolean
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
        {hasEntries && <ThinkingBubbles entries={entries} live={live} runDuration={runDuration}/>}
        {children}
      </div>
    </div>
  </article>
}
