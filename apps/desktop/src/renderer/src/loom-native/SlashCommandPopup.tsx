import { useEffect, useRef } from 'react'
import { useInterfaceLanguage } from '../interface-language'
import { Icon } from './icons'
import type { SlashCommand } from './slash-commands'

export function SlashCommandPopup({ id, options, activeIndex, onPick, onHover }: {
  id: string
  options: readonly SlashCommand[]
  activeIndex: number
  onPick(command: SlashCommand): void
  onHover(index: number): void
}) {
  const en = useInterfaceLanguage() === 'en'
  const list = useRef<HTMLDivElement>(null)
  const active = options[activeIndex]
  useEffect(() => {
    // Scroll just this list, never the conversation behind it.
    const menu = list.current
    const row = menu?.children[activeIndex] as HTMLElement | undefined
    if (!menu || !row) return
    if (row.offsetTop < menu.scrollTop) menu.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = row.offsetTop + row.offsetHeight - menu.clientHeight
    }
  }, [active, activeIndex])
  if (!active) return null
  return <div ref={list} id={id} className="ln-slash-commands" data-slot="slash-commands" role="listbox"
    aria-label={en ? 'Slash commands' : '斜杠命令'}>
    {options.map((command, index) => <button type="button" role="option" tabIndex={-1}
      key={command.id} id={`${id}-${command.id}`} aria-selected={index === activeIndex}
      onMouseDown={event => event.preventDefault()} onMouseEnter={() => onHover(index)} onClick={() => onPick(command)}>
      <Icon name={command.icon} size={16}/><strong>/{command.id}</strong><span>{en ? command.en : command.label}</span>
    </button>)}
  </div>
}
