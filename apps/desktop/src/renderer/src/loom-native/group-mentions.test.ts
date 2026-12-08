import { describe, expect, it } from 'vitest'
import { ALL_MEMBERS_MENTION, composerRecipients, mentionRecipient, mentionsIn } from './group-mentions'

// 规则照抄 Mikka `lib/group-mentions.ts:4-9`：正文里出现 `@<成员名>`（小写全包含）
// 就算点名，返回顺序按成员顺序。名册原样使用调用方交给群聊的当前成员。
const nova = { agentId: 'a-1', displayName: 'Nova' }
const iris = { agentId: 'a-2', displayName: 'Iris' }
const members = [nova, iris]

describe('group mentions in a plain text body', () => {
  it('names the member the body writes as @name', () => {
    expect(mentionsIn('请 @Nova 看一下这个接口', members)).toEqual(['a-1'])
    expect(mentionsIn('@Iris 先出一版', members)).toEqual(['a-2'])
  })

  it('matches case-insensitively, like the reference', () => {
    expect(mentionsIn('@nova 在吗', members)).toEqual(['a-1'])
    expect(mentionsIn('@NOVA 在吗', members)).toEqual(['a-1'])
  })

  it('returns every named member in member order, not in written order', () => {
    expect(mentionsIn('@Iris 和 @Nova 都看一下', members)).toEqual(['a-1', 'a-2'])
  })

  it('does not treat a name without @ as a mention', () => {
    expect(mentionsIn('Nova 看一下', members)).toEqual([])
    expect(mentionRecipient('Nova 看一下', members)).toBeUndefined()
  })

  it('does not match a partial name', () => {
    expect(mentionsIn('@Nov', members)).toEqual([])
  })

  it('never turns a blank name into a wildcard mention', () => {
    expect(mentionsIn('@ 随便说点什么', [{ agentId: 'a-3', displayName: '   ' }])).toEqual([])
    expect(mentionsIn('@', [{ agentId: 'a-3', displayName: '' }])).toEqual([])
  })

  it('addresses the first named member and leaves an unmentioned message to the server', () => {
    expect(mentionRecipient('@Iris 和 @Nova 都看一下', members)).toBe('a-2')
    // 没 @ 就不指定收件人：谁该答由服务端判断（Mikka group-chat-view.tsx:56）。
    expect(mentionRecipient('大家看看这个报错', members)).toBeUndefined()
  })
})

describe('seed localization never enters recipient routing', () => {
  const routedMembers = [
    { agentId: 'builtin', displayName: 'Pi 主助手' },
    { agentId: 'same-name-custom', displayName: 'Pi 主助手' }
  ]

  it('keeps an existing Chinese draft routable after the interface language changes', () => {
    expect(mentionRecipient('@Pi 主助手 请继续', routedMembers)).toBe('builtin')
  })

  it('does not route the English display translation as a stored identity', () => {
    expect(mentionRecipient('@Pi primary assistant 请继续', routedMembers)).toBeUndefined()
  })

  it('keeps same-stored-name conflicts on the original roster order instead of guessing by translation', () => {
    expect(mentionsIn('@Pi 主助手 看一下', routedMembers)).toEqual(['builtin', 'same-name-custom'])
    expect(mentionRecipient('@Pi 主助手 看一下', routedMembers)).toBe('builtin')
  })
})

describe('composer recipients', () => {
  // 去重照 Mikka `group-routing.ts:58` 的 `[...new Set(mentions)]`：同一个 @ 写两遍只算一个人。
  it('sends every mentioned member once, in roster order', () => {
    expect(composerRecipients('@Iris 和 @Nova 都看一下，@Nova 汇总', members)).toEqual({
      memberAgentIds: ['a-1', 'a-2'], allMembers: false,
      mentions: [{ agentId: 'a-1', displayName: 'Nova' }, { agentId: 'a-2', displayName: 'Iris' }]
    })
  })

  it('defaults to the lead by naming nobody at all', () => {
    // 不造 atom：Core 的 Default 地址就是主理人答（`collaboration.rs:4350-4358`）。
    expect(composerRecipients('大家看看这个报错', members)).toEqual({ memberAgentIds: [], allMembers: false, mentions: [] })
  })

  it('never routes an unknown or partial name', () => {
    expect(composerRecipients('@Nobody @Nov 看一下', members)).toEqual({ memberAgentIds: [], allMembers: false, mentions: [] })
  })

  it('sends @所有人 as one group broadcast instead of expanding the roster', () => {
    expect(composerRecipients(`${ALL_MEMBERS_MENTION} 十分钟后开会`, members)).toEqual({
      memberAgentIds: [], allMembers: true, mentions: []
    })
    // 广播盖过具体提及：整群都收，不留下子集成员名单。
    expect(composerRecipients(`${ALL_MEMBERS_MENTION} @Nova 十分钟后开会`, members)).toEqual({
      memberAgentIds: [], allMembers: true, mentions: []
    })
  })

  it('does not broadcast on an unaddressed message', () => {
    expect(composerRecipients('@ 所有人都在吗', members)).toEqual({ memberAgentIds: [], allMembers: false, mentions: [] })
  })
})
