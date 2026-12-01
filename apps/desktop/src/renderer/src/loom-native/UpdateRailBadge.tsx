import type { AppUpdateSnapshot } from '@contracts'
import { appUpdateBadgePresentation, type AppUpdateBadgePresentation } from '../app-update-presentation'
import { useUiText } from '../interface-language'
import type { BusinessEnvironment } from '../business-environment'
import { Icon, type IconName } from './icons'

/** The only updater bridge the persistent shell may read. Desktop wins; Server Web uses its
 * authenticated server updater. When neither exists the hook receives null and no badge renders. */
export function updateApiForShell(environment: BusinessEnvironment) {
  return environment.desktop?.appUpdates ?? environment.serverUpdates ?? null
}

export function updateRailBadgeIcon(kind: AppUpdateBadgePresentation['kind']): IconName {
  if (kind === 'ready') return 'check'
  if (kind === 'failed') return 'blocked'
  if (kind === 'available' || kind === 'downloading') return 'download'
  return 'refresh'
}

/** Compact rail badge. It is navigation-only: clicking opens Settings › About and never checks,
 * downloads or installs. All update facts come from appUpdateBadgePresentation. */
export function UpdateRailBadge({ snapshot, onOpen }: {
  snapshot: AppUpdateSnapshot | null
  onOpen(): void
}) {
  const t = useUiText()
  const presentation = appUpdateBadgePresentation(snapshot)
  if (!presentation) return null
  return <button
    type="button"
    className={`ln-update-badge is-${presentation.kind}`}
    data-testid="sidebar-update-badge"
    data-update-kind={presentation.kind}
    aria-label={t('打开关于与更新，{0}', presentation.accessibleLabel)}
    title={presentation.accessibleLabel}
    onClick={onOpen}
  >
    <Icon name={updateRailBadgeIcon(presentation.kind)} size={17}/>
    <span>{presentation.label}</span>
  </button>
}
