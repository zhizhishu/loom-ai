// 来源 pibot@6741737 web/src/Host.tsx:6161-6163（原生 details/summary，无 open 属性）
import type { AgentProfile } from './types'
import type { ChatThinkingEntry } from './thinking-projection'
import { Avatar } from './Avatar'
import './thinking.css'

/**
 * 思考块：原生 `<details>` + `<summary>` + `<pre>`，**不写 `open`** 就是默认折叠。
 *
 * 正文是纯 `<pre>` 文本节点：Core 已遮蔽过的正文原样交给浏览器转义显示，这里不解析
 * markdown、不 `dangerouslySetInnerHTML`、不做任何正则改写。没有正文就返回 `null`，
 * 不画空壳（气泡只在真有思考块时出现）。summary 文案与 loom-native 其它硬编码中文一致，
 * 不走 locales。
 *
 * 截断（`AgentRunExecutionEvidenceView.isTruncated`）只在折叠体内多一行**只读小字**，
 * 不给「查看完整内容」之类可点承诺（Core 正在去掉按需读取完整证据的预览后缀）。
 */
export function ThinkingBubble({ text, truncated = false }: { text: string; truncated?: boolean }) {
  if (typeof text !== 'string' || text.trim() === '') return null
  return <details className="ln-thinking-bubble" data-slot="thinking-bubble">
    <summary>思考过程</summary>
    <pre>{text}</pre>
    {truncated && <p className="ln-thinking-truncated">内容已按上限截断</p>}
  </details>
}

/**
 * 一个 run 的全部思考块。投影已按稳定 id 去重、按 sequence 排序，这里只照序渲染；
 * React key 用投影给的稳定 key，刷新 / 重复快照 / 历史回读都不会多出一个节点。
 */
export function ThinkingBubbles({ entries }: { entries?: readonly ChatThinkingEntry[] | null }) {
  if (!entries || entries.length === 0) return null
  return <>{entries.map(entry => <ThinkingBubble key={entry.key} text={entry.text} truncated={entry.truncated}/>)}</>
}

/**
 * 「回复还没落地」时的临时承载：思考块属于助手消息，消息还没出现（运行中尚无回复、回复被撤回/
 * 不在当前窗口）就先套**同款助手气泡壳**——`article.ln-message.is-assistant` + 与消息一致作者行
 * （群聊 `snapshot.members.length > 1` 才带头像/名字）+ `.ln-message-content`，里面只有思考块。
 *
 * **不伪造消息操作行**：没有复制按钮、没有时间戳、没有 `data-message-id`——它不是消息，只是
 * 借了消息的外观占位；回复落地后调用方改走消息内分支，这个壳自然消失。也没有思考块就返回 `null`。
 */
export function ThinkingShell({ runId, entries, agent = null, authorName, showAuthor }: {
  runId: string
  entries?: readonly ChatThinkingEntry[] | null
  agent?: AgentProfile | null
  authorName: string
  showAuthor: boolean
}) {
  if (!entries || entries.length === 0) return null
  return <article className="ln-message is-assistant" data-slot="thinking-shell" data-thinking-run-id={runId}>
    <span className="ln-message-avatar" aria-hidden="true"><Avatar agent={agent} name={authorName} size={28}/></span>
    <div className="ln-message-body">
      {showAuthor && <div className="ln-message-header ln-message-author"><span>{authorName}</span></div>}
      <div className="ln-message-content ln-message-with-thinking"><ThinkingBubbles entries={entries}/></div>
    </div>
  </article>
}
