import { useOptionalThreadClient } from './camp-client'
import { useEffect, useState } from 'react'
import { parseControlledMemberAvatarRef } from '@contracts'
import { uiAttribute } from './interface-language'
import {
  managedAvatarImage,
  type ManagedAvatarImage,
  type ManagedAvatarRead,
  type ManagedAvatarRenditionKind
} from './managed-avatar-cache'

type ManagedAvatarState = {
  read?: ManagedAvatarRead
  key: string
  settled: boolean
  image: ManagedAvatarImage | null
}

export function useManagedAvatarUrl(
  avatarRef: string | null,
  rendition: ManagedAvatarRenditionKind,
  readOverride?: ManagedAvatarRead | null
): { loading: boolean; url: string | null; image: ManagedAvatarImage | null } {
  const client = useOptionalThreadClient()
  if (readOverride === undefined && !client) {
    throw new Error(uiAttribute('共享页面缺少 ThreadClientProvider；浏览器不能使用 Desktop 默认适配。'))
  }
  const parsed = avatarRef ? parseControlledMemberAvatarRef(avatarRef) : null
  const read = parsed?.kind === 'managed'
    ? (readOverride ?? client?.memberAvatars.read ?? null)
    : null
  const key = parsed?.kind === 'managed' ? `${avatarRef}\u0000${rendition}` : null
  const [state, setState] = useState<ManagedAvatarState>({
    key: '',
    settled: false,
    image: null
  })

  useEffect(() => {
    if (!key || !avatarRef || !read) return undefined
    let ignore = false
    void managedAvatarImage(avatarRef, rendition, read).then((image) => {
      if (!ignore) setState({ key, read, settled: true, image })
    })
    return () => {
      ignore = true
    }
  }, [avatarRef, key, rendition, read])

  if (!key) return { loading: false, url: null, image: null }
  if (state.key !== key || state.read !== read) return { loading: true, url: null, image: null }
  return { loading: !state.settled, url: state.image?.url ?? null, image: state.image }
}
