import type { CSSProperties } from 'react'
import type { AgentProfile } from './types'
import { firstGrapheme } from '../member-identity'
import { Avatar } from './Avatar'

/** 群头像里最多叠几个成员头像（Mikka `components/nav/group-avatar.tsx:22` `STACKED = 3`）。 */
export const STACKED_MEMBERS = 3

/**
 * 默认横向叠放成员头像（Mikka `group-avatar.tsx:29-35`）；组合模式展示群名徽章和主助手。
 * 群还没有成员、或成员名单还没读到时退回标题首字母——所以挂到侧栏某一行
 * 绝不会因此发起请求（Mikka `CachedGroupAvatar`，`group-avatar.tsx:44-47`）。
 */
export function GroupAvatar({ title, members, size = 34, variant = 'stack', badgeText }: {
  title: string
  members?: readonly AgentProfile[] | null
  size?: number
  variant?: 'stack' | 'composite'
  badgeText?: string
}) {
  if (!members?.length) return <Avatar name={title} size={size}/>
  if (variant === 'composite') {
    const lead = members.find(agent => agent.isBuiltinPiPrimary) ?? members[0]
    return <span className="ln-group-avatar is-composite" aria-hidden="true"
      style={{ '--ln-avatar-size': `${size}px`, width: size, height: size } as CSSProperties}>
      <span className="ln-group-composite-disc" style={{ fontSize: Math.max(9, Math.round(size * 0.28)) }}>
        {badgeText || firstGrapheme(title || 'G')}
      </span>
      <span className="ln-group-composite-bot">
        <Avatar agent={lead} size={Math.round(size * 0.66)}/>
      </span>
    </span>
  }
  const stacked = members.slice(0, STACKED_MEMBERS)
  return <span className="ln-group-avatar" aria-hidden="true" style={{ '--ln-avatar-size': `${size}px` } as CSSProperties}>
    {stacked.map(agent => <Avatar key={agent.agentId} agent={agent} size={size}/>)}
  </span>
}
