// 抄自 mikka-current@250d2451（Win11 loom\reference\mikka-current，或 Bero /bundles/refs/mikka-current）：components/workspace-menu.tsx
import { useRef } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { currentUserDisplayName } from '@contracts'
import { useCurrentUserProfile } from '../CurrentUserProfile'
import type { CloudUser } from '../business-environment'
import { useInterfaceLanguage, useUiText } from '../interface-language'
import { Icon } from './icons'
import './profile-menu.css'

/** The identity stays mounted while the account menu hands focus to a dialog. */
export function ProfileMenu({ theme, shortcutKey, cloudUser, onAccount, onSettings, onHistory, onBack, onForward, onLogout }: {
  theme: 'day' | 'night'
  /** '⌘' or 'Ctrl' for the visible hint. */
  shortcutKey: string
  /** Host-declared cloud identity (Web simulated tenancy); absent keeps the local profile name. */
  cloudUser?: CloudUser | null
  onAccount?(): void
  onSettings(): void
  onHistory?(): void
  onBack?(): void
  onForward?(): void
  onLogout?(): void
}) {
  const t = useUiText()
  const english = useInterfaceLanguage() === 'en'
  const trigger = useRef<HTMLButtonElement>(null)
  const pending = useRef<(() => void) | null>(null)
  const { profile } = useCurrentUserProfile()
  const name = cloudUser?.displayName || currentUserDisplayName(profile)
  const initial = [...name][0] ?? 'L'
  const identity = cloudUser ? `${name}（${cloudUser.id}）` : name
  return <DropdownMenu.Root>
    <DropdownMenu.Trigger asChild>
      <button type="button" ref={trigger} className="ln-user-button" data-testid="sidebar-account-trigger" aria-label={t('个人与连接设置')} aria-description={identity} title={identity}>
        <span className="ln-user-initial" aria-hidden="true">{initial}</span><span className="ln-user-name">{name}</span>
      </button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <div className="ln-portal" data-theme={theme}>
        <DropdownMenu.Content className="ln-profile-menu" aria-label={t('个人与连接设置')} side="top" align="start" sideOffset={8} collisionPadding={12}
          onCloseAutoFocus={event => {
            const action = pending.current
            if (!action) return
            pending.current = null
            event.preventDefault()
            trigger.current?.focus({ preventScroll: true })
            action()
          }}>
          <DropdownMenu.Label className="ln-profile-menu-label" title={identity}>{identity}</DropdownMenu.Label>
          {onAccount && <DropdownMenu.Item className="ln-profile-menu-item" onSelect={() => { pending.current = onAccount }}>
            <Icon name="user" size={15}/><span>{english ? 'Profile and connection' : '个人与连接'}</span>
          </DropdownMenu.Item>}
          <DropdownMenu.Item className="ln-profile-menu-item" aria-keyshortcuts="Control+, Meta+," onSelect={() => { pending.current = onSettings }}>
            <Icon name="settings" size={15}/><span>{t('设置')}</span><kbd>{shortcutKey},</kbd>
          </DropdownMenu.Item>
          {onHistory && <DropdownMenu.Item className="ln-profile-menu-item" data-testid="sidebar-history-trigger" onSelect={() => { pending.current = onHistory }}>
            <Icon name="clock" size={15}/><span>{t('会话活动')}</span>
          </DropdownMenu.Item>}
          <DropdownMenu.Item className="ln-profile-menu-item" disabled={!onBack} onSelect={() => { pending.current = onBack ?? null }}>
            <Icon name="left" size={15}/><span>{english ? 'Previous conversation' : '上一条会话'}</span>
          </DropdownMenu.Item>
          <DropdownMenu.Item className="ln-profile-menu-item" disabled={!onForward} onSelect={() => { pending.current = onForward ?? null }}>
            <Icon name="right" size={15}/><span>{english ? 'Next conversation' : '下一条会话'}</span>
          </DropdownMenu.Item>
          {onLogout && <>
            <DropdownMenu.Separator className="ln-profile-menu-separator"/>
            <DropdownMenu.Item className="ln-profile-menu-item is-danger" onSelect={() => { pending.current = onLogout }}>
              <Icon name="left" size={15}/><span>{t('退出当前连接')}</span>
            </DropdownMenu.Item>
          </>}
        </DropdownMenu.Content>
      </div>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
}
