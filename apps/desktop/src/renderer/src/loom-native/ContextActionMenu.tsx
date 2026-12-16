import './context-action-menu.css'
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useUiText } from '../interface-language'
import { Icon, type IconName } from './icons'

export interface ContextActionItem {
  id: string
  label: string
  icon?: IconName
  danger?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  onSelect(): void
}

function moveFocus(event: KeyboardEvent<HTMLDivElement>): void {
  const { key, currentTarget } = event
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return
  const buttons = Array.from(currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'))
  if (!buttons.length) return
  event.preventDefault()
  event.stopPropagation()
  const index = buttons.findIndex(button => button === document.activeElement)
  const next = key === 'Home' ? 0 : key === 'End' ? buttons.length - 1
    : key === 'ArrowDown' ? (index + 1) % buttons.length
    : index <= 0 ? buttons.length - 1 : index - 1
  buttons[next].focus()
}

export function ContextActionMenu(props: {
  open: boolean
  anchor: { x: number; y: number } | null
  title?: string
  items: readonly ContextActionItem[]
  theme?: 'day' | 'night'
  onClose(): void
}): ReactElement | null {
  const { open, anchor, title, items, theme = 'day', onClose } = props
  const t = useUiText()
  const [panel, setPanel] = useState<HTMLDivElement | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const sheet = open && typeof window !== 'undefined' && window.matchMedia?.('(max-width: 640px), (pointer: coarse)').matches

  // Radix 的 Portal 在挂载后才有实际尺寸。短视口里允许菜单自身滚动。
  useLayoutEffect(() => {
    if (!panel || !anchor || sheet) return
    const { width, height } = panel.getBoundingClientRect()
    panel.style.left = `${Math.max(8, Math.min(anchor.x, window.innerWidth - width - 8))}px`
    panel.style.top = `${Math.max(8, Math.min(anchor.y, window.innerHeight - height - 8))}px`
  }, [panel, anchor, sheet, items, title])

  useEffect(() => {
    if (!panel) return
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node && panel.contains(event.target))) onClose()
    }
    window.addEventListener('scroll', onScroll, true)
    if (!sheet) window.addEventListener('resize', onClose)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onClose)
    }
  }, [panel, onClose, sheet])

  if (!open || !anchor || !items.length) return null
  const first = items.findIndex(item => !item.disabled)
  const hasIcons = items.some(item => Boolean(item.icon))
  const label = title || t('更多操作')
  // 与成员/助手弹窗共用 Radix 的焦点栈，Esc 只关最上面这一层。
  return <Dialog.Root open onOpenChange={next => { if (!next) onClose() }}>
    <Dialog.Portal>
      <div className="ln-portal" data-theme={theme} onContextMenu={event => { event.preventDefault(); event.stopPropagation() }}>
        <Dialog.Overlay className={`ln-context-backdrop${sheet ? ' is-sheet' : ''}`}
          onWheel={sheet ? undefined : onClose}
          onContextMenu={() => onClose()}/>
        <Dialog.Content ref={setPanel} className={`ln-context-action-menu${sheet ? ' is-sheet' : ''}`}
          aria-describedby={undefined}
          onOpenAutoFocus={event => {
            opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
            if (!(event.currentTarget instanceof HTMLElement)) return
            event.preventDefault()
            const initial = event.currentTarget.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')
            ;(initial ?? event.currentTarget).focus({ preventScroll: true })
          }}
          onCloseAutoFocus={event => {
            event.preventDefault()
            if (document.activeElement === document.body) opener.current?.focus({ preventScroll: true })
          }}>
          <Dialog.Title className="ln-context-title" hidden={!title}>{label}</Dialog.Title>
          <div role="menu" aria-label={label} onKeyDown={moveFocus}>
            {items.map((item, index) => <button key={item.id} type="button" role="menuitem"
              tabIndex={index === first ? 0 : -1} disabled={item.disabled}
              className={`ln-context-action${item.danger ? ' is-danger' : ''}${item.separatorBefore && index ? ' is-separated' : ''}`}
              onClick={event => { event.stopPropagation(); onClose(); item.onSelect() }}>
              {item.icon ? <Icon name={item.icon} size={16}/> : hasIcons ? <span className="ln-context-icon-spacer" aria-hidden="true"/> : null}
              <span>{item.label}</span>
            </button>)}
          </div>
          {sheet && <Dialog.Close asChild>
            <button type="button" className="ln-context-cancel">{t('取消')}</button>
          </Dialog.Close>}
        </Dialog.Content>
      </div>
    </Dialog.Portal>
  </Dialog.Root>
}
