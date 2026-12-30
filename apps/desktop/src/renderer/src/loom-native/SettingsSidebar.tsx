// LOOM 设置页的分区导航（自有实现）。
//
// 一份 DOM 同时服务两个宽度档：桌面是固定在左的第一栏（标题 + 搜索 + 分组），手机上收起成
// 一行「当前分区 + 展开按钮」，搜索与全部分区都放在可展开的面板里；排版由
// settings-page.css 的 760px 分支负责，这里只画结构与状态。
//
// 开合状态不归本组件持有：`open` / `onOpenChange` 由 SettingsPage 传入并持有，这样「有未保存
// 改动时先问、再收起」和 `guardSettingsLeave` 永远走同一条路径，本组件只把当前值画出来，
// 用户收起时老实回调，不自己改状态、也不自己弹确认。
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { useUiText } from '../interface-language'
import { Icon } from './icons'
import { LoomMark } from './Avatar'
import {
  SETTINGS_GROUPS,
  SETTINGS_GROUP_LABELS,
  SETTINGS_GROUP_TITLES,
  settingsSectionDef,
  type SettingsSectionDef,
  type SettingsSectionId
} from './settings-sections'
import { SETTINGS_SEARCH_EMPTY, settingsItemVisible } from './settings-sidebar-search'

/** 手机展开面板的 id：展开按钮的 `aria-controls` 与面板的 `id` 只用这一个常量，两边不会漂。 */
export const SETTINGS_NAV_PANEL_ID = 'ln-settings-sections'

/** 收起导航的宽度界限，与 settings-page.css 里 `@media(max-width:760px)` 是同一个值。 */
const PHONE_QUERY = '(max-width:760px)'

function readPhoneWidth(): boolean {
  return typeof window === 'undefined' ? false : window.matchMedia(PHONE_QUERY).matches
}

/** 订阅只在浏览器里发生：没有 window 时返回一个空的退订函数，服务端渲染不会碰 media query。 */
function subscribePhoneWidth(notify: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined
  const media = window.matchMedia(PHONE_QUERY)
  media.addEventListener('change', notify)
  return () => media.removeEventListener('change', notify)
}

/**
 * 现在是不是手机宽度。
 *
 * 服务端快照恒为 `false`，所以首帧永远按桌面两栏画：面板不会在第一帧被误藏，
 * 也不存在“水合前后 DOM 不一致”那一跳。挂载后由 matchMedia 的 change 事件驱动更新。
 */
export function usePhoneSettingsNav(): boolean {
  return useSyncExternalStore(subscribePhoneWidth, readPhoneWidth, () => false)
}

/**
 * 面板的键盘约定：只有「已经展开 + Esc」才收起面板。
 *
 * 收起动作本身由调用方执行，本组件下面的 effect 随后把焦点还给展开按钮；其它按键一概不抢，
 * 列表内部的方向键与 Tab 顺序仍按浏览器原生行为走。
 */
export function settingsNavEscape(open: boolean, key: string): boolean {
  return open && key === 'Escape'
}

/**
 * 搜索框的键盘约定：单结果 Enter 直接选中（仍走 onSelect 的未保存守卫）；
 * 多结果时 ArrowDown / ArrowUp 把焦点移到第一个 / 最后一个可见分区。
 * 其它按键一律不抢，IME 组合输入由调用方先挡掉。
 */
export function settingsSearchKeyAction(key: string, count: number): 'select' | 'first' | 'last' | null {
  if (key === 'Enter') return count === 1 ? 'select' : null
  if (count <= 1) return null
  if (key === 'ArrowDown') return 'first'
  if (key === 'ArrowUp') return 'last'
  return null
}

/** 分区列表里只有第一个可见分区会把 ArrowUp 还给搜索框；其余方向键留给浏览器。 */
export function settingsItemUpToSearch(key: string, first: boolean): boolean {
  return key === 'ArrowUp' && first
}

/** 搜索后的分组：顺序永远是分区表里的顺序，组标题只在组里还有条目时出现。 */
function settingsNavGroups(sections: readonly SettingsSectionDef[], query: string, label: (key: string) => string) {
  return SETTINGS_GROUPS.map(group => ({
    group,
    label: SETTINGS_GROUP_LABELS[group],
    items: sections.filter(section => section.group === group && settingsItemVisible({
      query,
      groupTitle: SETTINGS_GROUP_TITLES[group],
      groupLabel: SETTINGS_GROUP_LABELS[group],
      itemTitle: section.title,
      label: label(section.title),
      keywords: section.keywords,
      section: section.id
    }))
  }))
}

/** 收起态那一行左边的“当前分区”：图标 + 名字。它只是说明现在在哪一区，
 * 真正可点的是右边那个展开按钮，所以当前项不给按钮语义。 */
function SettingsCurrentItem({ section, current, phone }: { section: SettingsSectionDef; current: boolean; phone: boolean }) {
  const Item = phone ? 'div' : 'span'
  const Label = phone ? 'h1' : 'span'
  const t = useUiText()
  return <Item className="ln-settings-current-item" aria-current={current ? 'page' : undefined}>
    <Icon name={section.icon} size={17}/><Label className={phone ? 'ln-settings-title' : undefined}>{t(section.title)}</Label>
  </Item>
}

/** 面板里的一个分区条目。当前项带 `aria-current="page"`；点当前项也照样回调 onSelect，
 * 因为「再点一次当前分区 = 只收起面板」是页面的决定，导航不替它猜。 */
function SettingsNavItem({ section, active, onSelect }: {
  section: SettingsSectionDef
  active: boolean
  onSelect(id: SettingsSectionId): void
}) {
  const t = useUiText()
  return <button type="button" className={`ln-settings-item${active ? ' is-active' : ''}`}
    data-settings-section={section.id} aria-current={active ? 'page' : undefined} onClick={() => onSelect(section.id)}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      const panel = event.currentTarget.closest('.ln-settings-panel')
      const first = panel?.querySelector<HTMLElement>('.ln-settings-item')
      if (!settingsItemUpToSearch(event.key, first === event.currentTarget)) return
      event.preventDefault()
      panel?.querySelector<HTMLElement>('input')?.focus()
    }}>
    {section.id === 'about' ? <LoomMark/> : <Icon name={section.icon} size={17}/>}<span>{t(section.title)}</span>
    {section.id === 'about' && <Icon name="right" size={14}/>}
  </button>
}

/**
 * 设置分区导航。
 *
 * - ≥761px：两栏布局的第一栏，面板恒显示，`open` 只是手机上的状态（桌面 CSS 不看它）。
 * - ≤760px：默认收起。收起时 `hidden` 把整块面板移出 Tab 顺序与无障碍树，settings-page.css 的
 *   `[data-open="false"]` 规则同时兜住首帧；展开后搜索与全部分区都在面板里。
 *
 * 受控组件：`open` 与 `onOpenChange` 都由外部传入，这里不存内部副本，所以两个入口（页面、
 * 手机按钮）看到的永远是同一个开合状态。
 *
 * 所有可见文案都是中文源键，在渲染点经 useUiText 过界面语言目录。
 */
export function SettingsSidebar({ sections, current, query, onQuery, onSelect, title = '设置', open = false, onOpenChange = () => undefined }: {
  sections: readonly SettingsSectionDef[]
  current: SettingsSectionId
  query: string
  onQuery(value: string): void
  onSelect(id: SettingsSectionId): void
  title?: string
  /** 手机分区面板是否展开；桌面不看这个值（面板恒显示）。 */
  open?: boolean
  onOpenChange?(open: boolean): void
}) {
  const t = useUiText()
  const phone = usePhoneSettingsNav()
  const toggleRef = useRef<HTMLButtonElement | null>(null)
  const wasOpen = useRef(open)
  useEffect(() => {
    if (!open) return
    if (!phone) { onOpenChange(false); return }
    const panel = document.getElementById(SETTINGS_NAV_PANEL_ID)
    const selected = panel?.querySelector<HTMLElement>('.ln-settings-item.is-active') ?? panel?.querySelector('input')
    selected?.focus({ preventScroll: true })
    selected?.scrollIntoView?.({ block: 'nearest' })
  }, [open, phone, onOpenChange])
  // 面板一旦收起（Esc，或选中分区后由页面收起），焦点回到展开按钮，不留在被隐藏的条目上。
  useEffect(() => {
    if (wasOpen.current && !open) toggleRef.current?.focus()
    wasOpen.current = open
  }, [open])
  // 当前分区的展示信息：表里没有（旧存储值等）就退回默认分区的定义，栏里不会出现空行。
  const shown = sections.find(section => section.id === current) ?? settingsSectionDef(current)
  const groups = settingsNavGroups(sections, query, t)
  const matches = groups.flatMap(group => group.items)
  const about = matches.find(item => item.id === 'about')
  const noMatch = query.trim().length > 0 && !matches.length
  return <nav className="ln-settings-list" aria-label={t('设置分区')}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (open && event.key === 'Tab') {
        const stops = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('.ln-settings-panel :is(input,button)'))
        const edge = event.shiftKey ? stops[0] : stops.at(-1)
        if (event.target === edge) {
          event.preventDefault()
          ;(event.shiftKey ? stops.at(-1) : stops[0])?.focus()
        }
      }
      if (!settingsNavEscape(open, event.key)) return
      event.stopPropagation()
      onOpenChange(false)
    }}>
    <h2 className="ln-sr-only">{t(title)}</h2>
    <div className="ln-settings-current" inert={phone && open}>
      <SettingsCurrentItem section={shown} current={!open} phone={phone}/>
      <button type="button" ref={toggleRef} className="ln-settings-toggle"
        aria-expanded={open} aria-controls={SETTINGS_NAV_PANEL_ID}
        aria-label={open ? t('收起设置分区') : t('展开设置分区')}
        onClick={() => onOpenChange(!open)}>
        <Icon name="down" size={16}/>
      </button>
    </div>
    {/* 两个宽度档共用同一块面板：手机上收起时由 `hidden`（移出 Tab 顺序与无障碍树）加上
        settings-page.css 的 `[data-open="false"]` 一起挡住；桌面上 phone 恒为 false，面板不受影响。 */}
    {phone && open && <button type="button" tabIndex={-1} data-settings-dismiss="" className="ln-settings-scrim" aria-label={t('收起设置分区')} onClick={() => onOpenChange(false)}/>}
    <div className="ln-settings-panel" id={SETTINGS_NAV_PANEL_ID} data-settings-panel="" data-open={open ? 'true' : 'false'} hidden={phone && !open}>
      <label className="ln-settings-search">
        <Icon name="search" size={14}/>
        <input value={query} onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          const action = settingsSearchKeyAction(event.key, matches.length)
          if (!action) return
          if (action === 'select') { event.preventDefault(); onSelect(matches[0].id); return }
          const panel = event.currentTarget.closest('.ln-settings-panel')
          const items = panel ? Array.from(panel.querySelectorAll<HTMLElement>('.ln-settings-item')) : []
          const target = action === 'first' ? items[0] : items.at(-1)
          if (!target) return
          event.preventDefault()
          target.focus()
        }} aria-label={t('搜索设置')} placeholder={t('搜索设置')} onChange={event => onQuery(event.target.value)}/>
      </label>
      {noMatch && <p className="ln-settings-empty" role="status">{t(SETTINGS_SEARCH_EMPTY)}</p>}
      <div className="ln-settings-nav" data-settings-nav="">
        {groups.map(({ group, label, items }) => items.some(item => item.id !== 'about') && <div className="ln-settings-group" key={group}>
          <h3 className="ln-settings-group-title">{t(label)}</h3>
          {items.filter(section => section.id !== 'about').map(section => <SettingsNavItem key={section.id} section={section} active={section.id === current} onSelect={onSelect}/>)}
        </div>)}
      </div>
      {about && <SettingsNavItem section={about} active={current === 'about'} onSelect={onSelect}/>}
    </div>
  </nav>
}
