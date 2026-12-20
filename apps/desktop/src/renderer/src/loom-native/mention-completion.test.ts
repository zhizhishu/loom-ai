import { describe, expect, it } from 'vitest'
import { MAX_MENTION_OPTIONS, completeMention, filterMentionMembers, liveMentionQuery, mentionOptions, mentionQuery, mentionScope, type MentionMember } from './mention-completion'

const members: MentionMember[] = [
  { agentId: 'a1', displayName: 'Nova' },
  { agentId: 'a2', displayName: 'Iris' },
  { agentId: 'a3', displayName: 'Review Bot' }
]

// 上游 rakazo `packages/core/src/composer/composer-mentions.ts:112-159,170-198,220-233`：
// 光标处认 token、按名字排候选、补全只替换 token 本身。
describe('mentionQuery reads the @ token under the caret', () => {
  it('finds the token and its typed query', () => {
    expect(mentionQuery('你好 @Ir', 6, 6, members)).toEqual({ start: 3, end: 6, query: 'Ir' })
  })

  it('accepts Chinese prose without a space before the @', () => {
    expect(mentionQuery('请@No', 4, 4, members)).toEqual({ start: 1, end: 4, query: 'No' })
  })

  it('a6_f25_2 accepts Chinese prose without a space before the @', () => {
    expect(mentionQuery('给@No', 4, 4, members)).toEqual({ start: 1, end: 4, query: 'No' })
  })

  it('a6_f25_0 accepts Chinese prose without a space before the @', () => {
    expect(mentionQuery('看@No', 4, 4, members)).toEqual({ start: 1, end: 4, query: 'No' })
  })

  it('a6_f25_3 accepts Chinese prose without a space before the @', () => {
    expect(mentionQuery('查@No', 4, 4, members)).toEqual({ start: 1, end: 4, query: 'No' })
  })

  it('a6_f25_1 accepts Chinese prose without a space before the @', () => {
    expect(mentionQuery('写@No', 4, 4, members)).toEqual({ start: 1, end: 4, query: 'No' })
  })

  it('ignores an @ glued to a word', () => {
    expect(mentionQuery('foo@bar', 7, 7, members)).toBeNull()
    expect(mentionQuery('没有 @ 号', 6, 6, members)).toBeNull()
  })

  it('has no query while the user has a selection or the caret is out of range', () => {
    expect(mentionQuery('@Ir', 1, 3, members)).toBeNull()
    expect(mentionQuery('@Ir', 9, 9, members)).toBeNull()
  })

  it('covers the whole known name when the caret sits inside it', () => {
    expect(mentionQuery('@Nova 你好', 4, 4, members)).toEqual({ start: 0, end: 5, query: 'Nov' })
  })

  it('stops at the first non-name character for an unknown name', () => {
    expect(mentionQuery('@Iri 在吗', 4, 4, members)).toEqual({ start: 0, end: 4, query: 'Iri' })
  })

  // 已知全名里可以有空格（`Review Bot`）：光标停在第一个词里时右边界要盖住整个全名，
  // 否则补全只换掉前半截，留下后半截变成 `@Review Bot Bot 在吗`。
  it('covers a known full name that contains spaces', () => {
    const query = mentionQuery('@Review Bot 在吗', 3, 3, members)
    expect(query).toEqual({ start: 0, end: 11, query: 'Re' })
    expect(completeMention('@Review Bot 在吗', query!, members[2]))
      .toEqual({ text: '@Review Bot 在吗', caret: 12 })
  })

  it('does not eat spaces or later words when the rest is not the known full name', () => {
    expect(mentionQuery('@Review 看一下', 3, 3, members)).toEqual({ start: 0, end: 7, query: 'Re' })
    expect(mentionQuery('@Re view Bot 在吗', 3, 3, members)).toEqual({ start: 0, end: 3, query: 'Re' })
    expect(mentionQuery('@Re 在吗', 3, 3, members)).toEqual({ start: 0, end: 3, query: 'Re' })
    // 没有对应全名时，正文一字不动。
    expect(completeMention('@Re 在吗', mentionQuery('@Re 在吗', 3, 3, members)!, members[2]))
      .toEqual({ text: '@Review Bot 在吗', caret: 12 })
  })
})

describe('filterMentionMembers orders candidates the way the picker does', () => {
  it('keeps the given order for an empty query', () => {
    expect(filterMentionMembers(members, '').map(member => member.agentId)).toEqual(['a1', 'a2', 'a3'])
  })

  it('matches a word prefix before a word inside the name', () => {
    expect(filterMentionMembers(members, 'ir').map(member => member.agentId)).toEqual(['a2'])
    expect(filterMentionMembers(members, 'bot').map(member => member.agentId)).toEqual(['a3'])
    expect(filterMentionMembers(members, 'view').map(member => member.agentId)).toEqual(['a3'])
  })

  it('requires every query word to match', () => {
    expect(filterMentionMembers(members, 'review ir')).toEqual([])
    expect(filterMentionMembers(members, 'review bot').map(member => member.agentId)).toEqual(['a3'])
  })

  it('ranks a prefix hit above a middle hit and keeps ties in order', () => {
    const roster: MentionMember[] = [
      { agentId: 'b', displayName: 'Abb' },
      { agentId: 'a', displayName: 'Bobby' },
      { agentId: 'c', displayName: 'Bia' }
    ]
    expect(filterMentionMembers(roster, 'b').map(member => member.agentId)).toEqual(['a', 'c', 'b'])
  })

  it('never invents synthetic targets: an unknown name matches nobody', () => {
    expect(filterMentionMembers(members, 'everyone')).toEqual([])
    expect(filterMentionMembers(members, 'all')).toEqual([])
  })
})

describe('mentionOptions caps the list at ten', () => {
  it('keeps at most MAX_MENTION_OPTIONS candidates', () => {
    const roster = Array.from({ length: 14 }, (_, index) => ({ agentId: `a${index}`, displayName: `Bot ${index}` }))
    const options = mentionOptions(roster, '')
    expect(MAX_MENTION_OPTIONS).toBe(10)
    expect(options).toHaveLength(10)
    expect(options[0].agentId).toBe('a0')
  })
})

describe('completeMention replaces only the token', () => {
  it('keeps the text before and after and puts the caret after the name', () => {
    expect(completeMention('你好 @Ir 在吗', { start: 3, end: 6, query: 'Ir' }, members[1]))
      .toEqual({ text: '你好 @Iris 在吗', caret: 9 })
  })

  it('adds the trailing space when the mention ends the draft', () => {
    expect(completeMention('@Ir', { start: 0, end: 3, query: 'Ir' }, members[1]))
      .toEqual({ text: '@Iris ', caret: 6 })
  })

  it('replaces a full name that the caret was inside', () => {
    expect(completeMention('@Nova 你好', { start: 0, end: 5, query: 'Nov' }, members[1]))
      .toEqual({ text: '@Iris 你好', caret: 6 })
  })
})

// 弹层是上一帧的状态：Ctrl/Cmd+A 全选、光标离开 token、草稿被改写之后都不能再拦 Tab/Enter，
// 也不能拿旧区间去替换正文。
describe('liveMentionQuery only trusts a query the caret is still inside', () => {
  const query = { start: 3, end: 6, query: 'Ir' }

  it('keeps the displayed query while the collapsed caret is inside it', () => {
    expect(liveMentionQuery(query, '你好 @Ir', 4, 4)).toEqual(query)
    expect(liveMentionQuery(query, '你好 @Ir', 6, 6)).toEqual(query)
  })

  it('drops the query once the selection is not collapsed (Ctrl/Cmd+A)', () => {
    expect(liveMentionQuery(query, '你好 @Ir', 0, 6)).toBeNull()
    expect(liveMentionQuery(query, '你好 @Ir', 4, 6)).toBeNull()
  })

  it('drops the query when the caret left the token or the text changed', () => {
    expect(liveMentionQuery(query, '你好 @Ir', 1, 1)).toBeNull()
    expect(liveMentionQuery(query, '你好 @Ir', 8, 8)).toBeNull()
    expect(liveMentionQuery(query, '你好 @Xy', 6, 6)).toBeNull()
    expect(liveMentionQuery(query, '你好 Ir', 6, 6)).toBeNull()
    expect(liveMentionQuery(query, '你好 @Ir', -1, -1)).toBeNull()
  })

  it('has nothing to trust without a displayed query', () => {
    expect(liveMentionQuery(null, '你好 @Ir', 6, 6)).toBeNull()
  })
})

// 只在群聊、且会话条目与快照指向同一个会话时开候选：单聊 / 快照缺失 / 不同步都不查也不弹。
describe('mentionScope gates completion to a synced group', () => {
  const snapshot = { thread: { id: 'th-1' } }

  it('opens for a group whose item and snapshot agree', () => {
    expect(mentionScope({ threadId: 'th-1' }, snapshot, true)).toBe('th-1')
  })

  it('stays shut in a one-to-one conversation', () => {
    expect(mentionScope({ threadId: 'th-1' }, snapshot, false)).toBeNull()
  })

  it('stays shut when the snapshot belongs to another conversation', () => {
    expect(mentionScope({ threadId: 'th-2' }, snapshot, true)).toBeNull()
    expect(mentionScope({ threadId: null }, snapshot, true)).toBeNull()
  })

  it('stays shut before the item or the snapshot exists', () => {
    expect(mentionScope({ threadId: 'th-1' }, null, true)).toBeNull()
    expect(mentionScope(null, snapshot, true)).toBeNull()
  })
})

// 候选原样使用调用方给的名册，不按任何身份标记二次筛选。
describe('mention candidates use the roster passed in', () => {
  const roster: MentionMember[] = [
    { agentId: 'a1', displayName: 'Nova' },
    { agentId: 'a4', displayName: 'Luna' }
  ]

  it('offers exactly the members passed in, keeping the given order', () => {
    expect(mentionOptions(roster, '').map(member => member.agentId)).toEqual(['a1', 'a4'])
    expect(mentionOptions(roster, 'lun').map(member => member.agentId)).toEqual(['a4'])
  })

  it('leaves @ name resolution and inserted text untouched', () => {
    const text = '@Nova 在吗'
    expect(mentionQuery(text, 5, 5, roster)).toEqual({ start: 0, end: 5, query: 'Nova' })
    expect(completeMention(text, { start: 0, end: 5, query: 'Nova' }, roster[0]))
      .toEqual({ text: '@Nova 在吗', caret: 6 })
  })
})

describe('localized mention labels keep stored routing names', () => {
  it('matches and inserts the persisted Chinese name while displaying the localized label', () => {
    const member = { agentId: 'builtin', displayName: 'Pi primary assistant', storageName: 'Pi 主助手' }
    const text = '@Pi'
    const query = mentionQuery(text, text.length, text.length, [member])
    expect(query).not.toBeNull()
    expect(completeMention(text, query!, member).text).toBe('@Pi 主助手 ')
  })
})
