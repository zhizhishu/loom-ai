import type { CSSProperties } from 'react'
import type { AgentProfile } from './types'
import { MemberAvatar } from '../MemberAvatar'
import { LivingAvatarFrame, type LivingAvatarProps } from '../OpenBotAvatar'
import { firstGrapheme } from '../member-identity'
import brandImage from './assets/loom-brand-user-approved-256.webp'

export type { BotLivingState } from '../OpenBotAvatar'

export function Avatar({ agent, size = 34, name, ...living }: LivingAvatarProps & {
  agent?: AgentProfile | null; size?: number; name?: string
}) {
  const fallback = !agent && <span className="ln-avatar-fallback" aria-hidden="true">{firstGrapheme(name || 'L')}</span>
  return <span className="ln-avatar" style={{ '--ln-avatar-size': `${size}px` } as CSSProperties}>
    {agent ? <MemberAvatar {...living} agentId={agent.agentId} avatarRef={agent.avatarRef} displayName={agent.displayName} size="workspace" decorative
      // Only the Core marker selects LOOM's signature silhouette; saved images win.
      builtinPiPrimary={agent.isBuiltinPiPrimary === true}/>
      : living.livingState || living.thinking || living.pokeable || living.showRunningDot || living.showPendingDot
        ? <LivingAvatarFrame {...living}>{fallback}</LivingAvatarFrame>
        : fallback}
  </span>
}

/** User-selected LOOM identity. This never changes a member's personal avatar. */
export function LoomMark() {
  return <img className="ln-brand-mark" src={brandImage} width={30} height={30}
    alt="LOOM" draggable={false}
    style={{ display: 'block', objectFit: 'contain', borderRadius: 8 }}/>
}
