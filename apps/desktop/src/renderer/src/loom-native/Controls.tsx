import { useRef, type ReactElement, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import * as Menu from '@radix-ui/react-dropdown-menu'
import { useUiText } from '../interface-language'
import { Icon } from './icons'
import './controls.css'

export type Choice = { value: string; label: string; description?: string; icon?: ReactNode; disabled?: boolean }

/** One keyboard-accessible, theme-scoped menu instead of browser-native select chrome. */
export function ChoiceMenu({ value, choices, onChange, label, theme = 'day', disabled, className = '', testId }: {
  value: string; choices: readonly Choice[]; onChange(value: string): void; label: string
  theme?: 'day' | 'night'; disabled?: boolean; className?: string; testId?: string
}) {
  const t = useUiText()
  const selected = choices.find(item => item.value === value)
  return <Menu.Root><Menu.Trigger asChild><button type="button" className={`ln-choice ${className}`} data-testid={testId} data-slot="choice-trigger" aria-label={label} disabled={disabled}>
    {selected?.icon}<span>{selected?.label ?? t('选择…')}</span><Icon name="down" size={13}/>
  </button></Menu.Trigger><Menu.Portal><div className="ln-portal" data-theme={theme}>
    <Menu.Content className="ln-choice-menu" data-slot="choice-menu" align="end" sideOffset={8} collisionPadding={12}>
      <Menu.RadioGroup value={value} onValueChange={onChange}>{choices.map(choice => <Menu.RadioItem key={choice.value} value={choice.value} className="ln-choice-item" data-slot="choice-item" disabled={choice.disabled}>
        {choice.icon}<span><strong>{choice.label}</strong>{choice.description && <small>{choice.description}</small>}</span>
        <Menu.ItemIndicator className="ln-choice-check"><Icon name="check" size={15}/></Menu.ItemIndicator>
      </Menu.RadioItem>)}</Menu.RadioGroup>
    </Menu.Content>
  </div></Menu.Portal></Menu.Root>
}

export function SurfaceDialog({ open, title, description, theme = 'day', onClose, children, className = '', onOpenAutoFocus, onCloseAutoFocus, presentation = 'modal', closeLabel, closeButtonClassName }: {
  open: boolean; title: string; description?: string; theme?: 'day' | 'night'; onClose(): void; children: ReactNode; className?: string
  onOpenAutoFocus?(event: Event): void; onCloseAutoFocus?(event: Event): void
  presentation?: 'modal' | 'page'; closeLabel?: string; closeButtonClassName?: string
}) {
  const t = useUiText()
  const page = presentation === 'page'
  const dismissLabel = closeLabel ?? (page ? t('返回') : t('关闭窗口'))
  // Controlled dialogs have no Dialog.Trigger for Radix to return to.
  const opener = useRef<HTMLElement | null>(null)
  const openFocus = (event: Event) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    onOpenAutoFocus?.(event)
    if (event.defaultPrevented) return
    event.preventDefault()
    const surface = event.currentTarget
    if (!(surface instanceof HTMLElement)) return
    const initial = surface.querySelector<HTMLElement>('[data-dialog-initial-focus]:not(:disabled)')
    initial?.focus({ preventScroll: true })
    if (!surface.contains(document.activeElement)) surface.focus({ preventScroll: true })
  }
  const closeFocus = (event: Event) => {
    onCloseAutoFocus?.(event)
    const target = opener.current
    opener.current = null
    if (event.defaultPrevented || document.activeElement !== document.body || !target?.isConnected || target.closest('[inert]')) return
    event.preventDefault()
    target.focus({ preventScroll: true })
  }
  return <Dialog.Root open={open} onOpenChange={value => { if (!value) onClose() }}><Dialog.Portal>
    <div className="ln-portal" data-theme={theme}>{!page && <Dialog.Overlay className="ln-modal-backdrop" data-slot="dialog-backdrop"/>}
      <Dialog.Content className={`ln-surface-dialog ${page ? 'ln-page-dialog' : ''} ${className}`} data-slot="dialog" tabIndex={-1} onOpenAutoFocus={openFocus} onCloseAutoFocus={closeFocus} {...(!description ? { 'aria-describedby': undefined } : {})}>
        <header className={`ln-surface-title ${page ? 'is-page' : ''}`}><div className={page ? 'ln-page-titlebar' : ''}>
          {page && <button type="button" className="ln-page-back" data-testid="surface-dialog-back" aria-label={dismissLabel} onClick={onClose}><Icon name="left" size={16}/><span>{dismissLabel}</span></button>}
          <div><Dialog.Title data-slot="dialog-title">{title}</Dialog.Title>{description && <Dialog.Description>{description}</Dialog.Description>}</div>
        </div>
          {!page && <button type="button" className={closeButtonClassName ? `ln-icon-button ${closeButtonClassName}` : 'ln-icon-button'} data-testid="surface-dialog-close" aria-label={dismissLabel} onClick={onClose}><Icon name="close"/></button>}</header>
        {children}
      </Dialog.Content>
    </div>
  </Dialog.Portal></Dialog.Root>
}

export function FormMessage({ error, children }: { error?: boolean; children: ReactNode }) {
  return <p className={`ln-form-message ${error ? 'is-error' : ''}`} role={error ? 'alert' : 'status'}>{children}</p>
}

export interface ConfirmDialogProps {
  open: boolean
  title: string
  description?: string
  theme?: 'day' | 'night'
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  busy?: boolean
  onConfirm(): void
  onCancel(): void
}

export function ConfirmDialog(props: ConfirmDialogProps): ReactElement {
  const { open, title, description, theme = 'day', confirmLabel, cancelLabel, danger, busy, onConfirm, onCancel } = props
  const t = useUiText()
  const opener = useRef<HTMLElement | null>(null)
  return <Dialog.Root open={open} onOpenChange={next => { if (!next && !busy) onCancel() }}>
    <Dialog.Portal>
      <div className="ln-portal" data-theme={theme}>
        <Dialog.Overlay className="ln-modal-backdrop ln-confirm-backdrop" data-slot="dialog-backdrop"/>
        <Dialog.Content className="ln-surface-dialog ln-confirm-dialog" role="alertdialog"
          aria-busy={busy} {...(!description ? { 'aria-describedby': undefined } : {})}
          onOpenAutoFocus={() => { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null }}
          onCloseAutoFocus={() => { if (document.activeElement === document.body) opener.current?.focus({ preventScroll: true }) }}>
          <Dialog.Title>{title}</Dialog.Title>
          {description && <Dialog.Description>{description}</Dialog.Description>}
          <div className="ln-confirm-actions">
            <button type="button" className={danger ? 'ln-action is-primary' : 'ln-action'} disabled={busy} onClick={onCancel}>{cancelLabel ?? t('取消')}</button>
            <button type="button" className={danger ? 'ln-action is-danger' : 'ln-action is-primary'} disabled={busy} onClick={onConfirm}>{confirmLabel ?? t('确认')}</button>
          </div>
        </Dialog.Content>
      </div>
    </Dialog.Portal>
  </Dialog.Root>
}

export function UnsavedNotice(props: {
  onDiscard(): void
  onKeep(): void
  open?: boolean
  theme?: 'day' | 'night'
  title?: string
  description?: string
}): ReactElement {
  const t = useUiText()
  const { open, theme, title, description, onKeep, onDiscard } = props
  return <ConfirmDialog open={open ?? true} theme={theme} title={title ?? t('改动还没保存')} description={description}
    danger cancelLabel={t('继续编辑')} confirmLabel={t('放弃修改并关闭')} onCancel={onKeep} onConfirm={onDiscard}/>
}
