import { uiAttribute } from './interface-language'
import { useState, type CSSProperties } from 'react'
import { parseControlledMemberAvatarRef } from '@contracts'
import { firstGrapheme } from './member-identity'
import { identityColorToken } from './theme'
import { avatarDisplayStyle } from './member-avatar-crop'
import { useManagedAvatarUrl } from './use-managed-avatar'
import { LivingAvatarFrame, OpenBotAvatar, type LivingAvatarProps } from './OpenBotAvatar'
import { openBotAvatarShape } from './open-bot-avatar-catalog'
import { avatarInkFor, defaultBotAvatar, defaultBotAvatarColor } from './default-bot-avatar'

export type MemberAvatarSize = 'execution' | 'mention' | 'list' | 'workspace' | 'picker' | 'profile'

const MEMBER_AVATAR_PIXEL_SIZE: Readonly<
  Record<MemberAvatarSize, number>
> = {
  execution: 20,
  mention: 28,
  list: 32,
  workspace: 34,
  picker: 44,
  profile: 50
}

export interface MemberAvatarProps extends LivingAvatarProps {
  agentId: string
  avatarRef: string | null
  displayName: string
  size?: MemberAvatarSize
  decorative?: boolean
  className?: string
  /** Core's seeded built-in Pi primary marker; never inferred from the runtime. */
  builtinPiPrimary?: boolean
}

export function MemberAvatar({
  agentId,
  avatarRef,
  displayName,
  size = 'list',
  decorative = false,
  className,
  builtinPiPrimary = false,
  ...living
}: MemberAvatarProps): React.JSX.Element {
  const parsed = avatarRef ? parseControlledMemberAvatarRef(avatarRef) : null
  const managed = useManagedAvatarUrl(avatarRef, 'icon')
  // Keyed per rendition so one failed load never hides a different avatar.
  const renditionKey = parsed?.kind === 'bot'
    ? `${avatarRef}:bot`
    : parsed?.kind === 'managed'
      ? `${avatarRef}:icon`
      : 'fallback'
  const [failedRenditionKey, setFailedRenditionKey] = useState<string | null>(null)
  const failed = failedRenditionKey === renditionKey
  const hasManagedImage = parsed?.kind === 'managed' && managed.url && !failed
  const savedBotShape = parsed?.kind === 'bot' ? openBotAvatarShape(parsed.id) : null
  // A saved shape ref renders exactly what the user chose. A member with no
  // renderable ref gets the one shape+color pair this agentId always resolves to,
  // instead of the black name badge. An unknown saved shape id stays a resource
  // failure and falls through to the initials.
  const generated = parsed === null ? defaultBotAvatar(agentId, builtinPiPrimary) : null
  const botAvatar = parsed?.kind === 'bot'
    ? savedBotShape && parsed.color
      ? { shape: savedBotShape, color: parsed.color }
      : null
    : generated
  const fallbackColor = defaultBotAvatarColor(agentId)
  const style = {
    '--member-avatar-accent': identityColorToken(agentId),
    '--member-avatar-size': `${MEMBER_AVATAR_PIXEL_SIZE[size]}px`,
    '--member-avatar-fallback': fallbackColor,
    '--member-avatar-fallback-ink': avatarInkFor(fallbackColor)
  } as CSSProperties
  // A poke button must not be hidden by an ancestor with decorative image semantics.
  const semanticProps = living.pokeable ? {} : decorative
    ? { 'aria-hidden': true }
    : { role: 'img', 'aria-label': uiAttribute("{0}的头像", String(displayName)) }
  const picture = botAvatar ? null : hasManagedImage
    ? <img className="member-avatar-image" src={managed.url ?? undefined}
        style={managed.image?.displayCrop ? avatarDisplayStyle(managed.image.displayCrop, managed.image.width, managed.image.height) : undefined}
        alt="" draggable={false} onError={() => setFailedRenditionKey(renditionKey)}/>
    : <span className="member-avatar-fallback" aria-hidden="true">{firstGrapheme(displayName)}</span>

  return (
    <span
      className={[
        'member-avatar',
        managed.loading ? 'member-avatar--loading' : '',
        className ?? ''
      ].filter(Boolean).join(' ')}
      style={style}
      aria-busy={!decorative && managed.loading ? true : undefined}
      {...semanticProps}
    >
      {botAvatar ? (
        <OpenBotAvatar
          {...living}
          agentId={agentId}
          definition={botAvatar.shape.definition}
          color={botAvatar.color}
          organic={generated?.organic}
          // The surrounding member-avatar span owns the accessible name.
          label=""
          className="member-avatar-bot"
        />
      ) : living.livingState || living.thinking || living.pokeable || living.showRunningDot || living.showPendingDot
        ? <LivingAvatarFrame {...living}>{picture}</LivingAvatarFrame>
        : picture}
    </span>
  )
}
