import type { SendRecipients } from './service'

/**
 * 群聊 @ 提及：照抄 Mikka `lib/group-mentions.ts:4-9` 的规则——消息正文里出现
 * `@<成员名>`（小写全包含）就算提到了那个成员，纯文本识别，不靠富文本编辑器，
 * 也不读任何隐藏元数据。LOOM 的输入框就是 textarea，正文是唯一的事实源。
 */
export interface MentionCandidate {
  agentId: string
  displayName: string
}

/** 正文里的`@所有人`： Core 在正文/历史里把它渲染成`@所有队员`（camp_content.rs:530、803），两种写法都算广播。 */
export const ALL_MEMBERS_MENTION = '@所有人'
export const ALL_MEMBERS_ALIASES: readonly string[] = [ALL_MEMBERS_MENTION, '@所有队员']

/** 正文里被 `@` 点到名的成员，按传入的成员顺序（与 Mikka 一致）。 */
export function mentionsIn(body: string, members: readonly MentionCandidate[]): string[] {
  const text = body.toLowerCase()
  return members
    .filter(member => member.displayName.trim() !== '' && text.includes(`@${member.displayName.trim().toLowerCase()}`))
    .map(member => member.agentId)
}

/**
 * 群聊输入框这条消息指给谁：正文里 @ 到的**每个**成员，按名册顺序去重（Mikka
 * `lib/coordinator/group-routing.ts:52-59` 的 `responders: [...new Set(mentions)]`），
 * 或者 `@所有人` 的整群广播。
 * 正文没点名时**不造成员 atom**：Core 的 `ThreadMessageAddress::Default` 就是
 * 「没点名 → 主理人回答」（`crates/loom-core/src/collaboration.rs:4350-4358`）。
 * 替用户写一个他没写的 `@Lead` 会从 `render_plain_text` 里真的印到消息正文上。
 */
export function composerRecipients(body: string, members: readonly MentionCandidate[]): Required<SendRecipients> {
  // `@所有人` 是广播：整群都收（Core 收到 all_members atom，不是展开后的成员表）。
  if (ALL_MEMBERS_ALIASES.some(alias => body.includes(alias))) return { memberAgentIds: [], allMembers: true, mentions: [] }
  // 同一个人 @ 多遍只算一次；带上正文写法，service 才能把 `@名字` 原位换成 atom。
  const mentions = [...new Set(mentionsIn(body, members))]
    .flatMap(agentId => members
      .filter(member => member.agentId === agentId && member.displayName.trim() !== '')
      .map(member => ({ agentId, displayName: member.displayName.trim() })))
  return { memberAgentIds: mentions.map(mention => mention.agentId), allMembers: false, mentions }
}

/**
 * 单个助手的界面（全权限开关、模式面板）要找的是「正文里最先被 @ 的那位」。
 * 发消息不再用它：那条路走 `composerRecipients`，多 @ 会整份交给 Core。
 */
export function mentionRecipient(body: string, members: readonly MentionCandidate[]): string | undefined {
  const text = body.toLowerCase()
  let first: { agentId: string; at: number } | undefined
  for (const member of members) {
    const name = member.displayName.trim().toLowerCase()
    if (!name) continue
    const at = text.indexOf(`@${name}`)
    if (at === -1) continue
    if (!first || at < first.at) first = { agentId: member.agentId, at }
  }
  return first?.agentId
}
