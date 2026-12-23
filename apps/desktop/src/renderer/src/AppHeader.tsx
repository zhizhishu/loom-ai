import type { ThreadSnapshot } from '@contracts'
import type { ReactNode, Ref } from 'react'
import { PanelToggleIcon } from './PanelToggleIcon'
import { MobileBack } from './MobileLayout'
import { UiText, uiAttribute } from './interface-language'

export function AppHeader({
  threadTitle,
  contextLabel,
  thread,
  detailEntryHostRef,
  onFocusApprovals,
  onBack,
  onOpenConversationList,
  conversationListButtonRef,
  conversationListLabel = '打开主菜单',
  leading,
  hideTitle = false,
  conversationActions
}: {
  threadTitle: string | null
  contextLabel: string | null
  thread: ThreadSnapshot | null
  detailEntryHostRef?(host: HTMLDivElement | null): void
  onFocusApprovals(): void
  onBack?(): void
  onOpenConversationList?(trigger: HTMLButtonElement): void
  conversationListButtonRef?: Ref<HTMLButtonElement>
  conversationListLabel?: string
  leading?: ReactNode
  hideTitle?: boolean
  conversationActions?: ReactNode
}): React.JSX.Element {
  const title = threadTitle ?? uiAttribute('正在打开对话')
  const pendingApprovals = thread?.approvals.filter((approval) => approval.status === 'pending').length ?? 0
  return (
    <header className={leading ? 'topbar camp-topbar mission-session-header' : 'topbar camp-topbar'}>
      <div className="topbar-conversation-context">
        {leading}
        {onOpenConversationList && <button
          ref={conversationListButtonRef}
          className="mobile-icon-button mobile-conversation-list-open"
          type="button"
          aria-label={conversationListLabel}
          onClick={event => onOpenConversationList(event.currentTarget)}
        ><PanelToggleIcon side="left" visible={false} /></button>}
        {onBack && <MobileBack label={uiAttribute("返回对话列表")} onClick={onBack} />}
        <div id="loom-thread-identity-slot" className="loom-thread-identity-slot" />
        <div className="context-breadcrumb" hidden={hideTitle}>
          {contextLabel && <span className="context-project">{contextLabel}</span>}
          {contextLabel && <span className="context-sep" aria-hidden="true">›</span>}
          <h1 title={title}>{title}</h1>
        </div>
        <div className="topbar-context-status" aria-live="polite">
          {pendingApprovals > 0 && (
            <button
              className="approval-badge"
              type="button"
              onClick={onFocusApprovals}
              aria-label={uiAttribute("待审批 {0}，定位输入框上方审批", String(pendingApprovals))}
            ><UiText zh={"◆ 待审批 "} />{pendingApprovals}
            </button>
          )}
        </div>
        <div className="camp-detail-entry-host" ref={detailEntryHostRef}><div className="camp-detail-entry-slot" data-detail-slot="primary" /><div className="camp-detail-entry-slot" data-detail-slot="single-chat" /><div className="camp-detail-entry-slot" data-detail-slot="tasks" /></div>
        {conversationActions}
      </div>
    </header>
  )
}
