import type { ReactNode } from 'react'
import './settings-primitives.css'
import { FormMessage } from './Controls'
import { Icon, type IconName } from './icons'

/**
 * 分区：一个可选的组标题 + 若干行。
 *
 * 同组行共享一个外框，行与行之间只有发丝线。省略重复的组标题时，搜索仍可定位整组。
 * `id` 只在真的画了标题时挂到 `<section>` 的 `aria-labelledby` 上：页面 h1 已经是当前分区名，
 * 组标题从 h2 起算，所以行内不再有跳级标题。`action` 固定在标题行的右端，用来放“立即检查”
 * 这类整组动作，而不是每行各放一个。
 */
export function SettingsSection({
  className, id,
  title,
  description,
  action,
  children
}: {
  className?: string
  id?: string
  /** 页面标题已经点出这一组时可以不画（例如账户页里的「退出」）。 */
  title?: string
  description?: string
  action?: ReactNode
  children: ReactNode
}) {
  return <section id={title ? undefined : id} className={className ? `ln-settings-section ${className}` : 'ln-settings-section'} aria-labelledby={title ? id : undefined}>
    {(title || description || action) && <header className="ln-settings-section-head">
      {/* 没有标题也保留这一列：动作才会被 space-between 推到右端，而不是挤到左边。 */}
      <div className="ln-settings-section-copy">
        {title && <h2 id={id} className="ln-settings-section-title">{title}</h2>}
        {description && <p className="ln-settings-section-description">{description}</p>}
      </div>
      {action && <div className="ln-settings-section-action">{action}</div>}
    </header>}
    <div className="ln-settings-rows" data-settings-rows="">{children}</div>
  </section>
}

/** 一行的左半边：可选图标 + 标题 + 可选说明。图标只是被命名事物的附属标记（`Icon`
 * 自带 `aria-hidden`），语义全靠标题与说明承载。 */
function SettingRowCopy({ icon, title, description }: { icon?: IconName; title: string; description?: ReactNode }) {
  // 诊断详情等可展开的内容不能嵌在段落中。
  const Description = typeof description === 'string' ? 'p' : 'div'
  return <div className="ln-settings-row-copy">
    {icon && <Icon name={icon} size={17}/>}
    <div>
      <span className="ln-settings-row-title">{title}</span>
      {description && <Description className="ln-settings-row-description">{description}</Description>}
    </div>
  </div>
}

/**
 * 一行设置：左侧标题与说明，右侧值或控件。
 *
 * 单行不给自己的底色/描边/圆角——行如果需要看起来不同，改的是它装的内容，不是行本身。
 * `title` 是可见文本，行没有可访问名，所以控件自己带标签（例如 `SettingSwitch` 的
 * `aria-label`）；说明允许是节点，方便把「已开启 / 已关闭」这类真实状态拼在标题下面。
 */
export function SettingRow({
  title,
  description,
  icon,
  details,
  children
}: {
  title: string
  description?: ReactNode
  icon?: IconName
  /** 行下方独立全宽的详情区，不参与右侧控件的排列。 */
  details?: ReactNode
  children?: ReactNode
}) {
  return <div className="ln-settings-row">
    <SettingRowCopy icon={icon} title={title} description={description}/>
    <div className="ln-settings-row-control">{children}</div>
    {details}
  </div>
}

/** 加载骨架行：形状与真实行一致，避免第一帧跳动；它不承载任何真实值。 */
function SettingSkeletonRow() {
  return <div className="ln-settings-row is-loading">
    <div className="ln-settings-row-copy"><div><span className="ln-settings-skeleton"/></div></div>
    <div className="ln-settings-row-control"><span className="ln-settings-skeleton is-short"/></div>
  </div>
}

/**
 * 还没读到数据的行：保留分区形状，并且把“正在读”本身说清楚。
 *
 * 它是一个 `role="status"` 的容器（标签同时给读屏和可见的 sr-only 文本），不画成空名单——
 * 读取失败和空列表是另外两件事，由调用方给；这里只表示“还在读”。
 */
export function SettingsLoading({ label, rows = 3 }: { label: string; rows?: number }) {
  const count = Math.max(0, Math.trunc(rows))
  return <div className="ln-settings-loading" data-loading-placeholder="" role="status" aria-label={label}>
    <span className="ln-sr-only">{label}</span>
    {Array.from({ length: count }, (_, index) => <SettingSkeletonRow key={index}/>)}
  </div>
}

/**
 * 一个行内开关：只报告“用户要改成相反值”，勾选值、保存、失败回退都归调用方。
 *
 * 三种“改不了”是不同的事实，不能压成一个 `disabled`：
 * - `disabled` —— 这次真的不能改，走原生 `disabled`，键盘与读屏都跳过；
 * - `busy` —— 这一次保存还在飞。屏幕上显示的就是正在写的值，控件必须留在 Tab 顺序与
 *   焦点环里，所以只用 `aria-disabled` 说明状态；此时点击一律丢弃，同一次改动不会被
 *   提交第二次（调用方的保存失败重试由它自己的入口负责）；
 * - 其余情况 —— 点一次报告一次相反值，不在本层做乐观或回退。
 *
 * 原生 `<button type="button" role="switch">` 而不是复选框：它不参与表单提交，也不吃
 * 标签默认行为，行标题与说明留在 `SettingRow` 里。
 */
export function SettingSwitch({ checked, disabled = false, busy = false, label, onChange }: {
  checked: boolean
  /** 这次真的不能改：原生禁用。 */
  disabled?: boolean
  /** 这一次保存还在飞：仍可聚焦，但不再接受第二次提交。 */
  busy?: boolean
  /** 可访问名；可见标题在行上。 */
  label: string
  onChange(checked: boolean): void
}) {
  const blocked = disabled || busy
  return <button type="button" className="ln-toggle" role="switch" aria-checked={checked} aria-label={label}
    aria-disabled={disabled || busy || undefined} disabled={disabled}
    onClick={() => { if (blocked) return; onChange(!checked) }}><i/></button>
}

/**
 * 一次保存失败：一句实话 + 对这次改动的同一次重试。
 *
 * 值已经回到后端真实值、草稿留在原地，提示就停在同一位置，不关分区、不弹浮层、不换入口；
 * 重试按钮复用的是这次提交本身，所以不会产生第二条身份不同的写入。
 */
export function SettingsSaveError({ message, retryLabel, onRetry }: { message: string; retryLabel: string; onRetry(): void }) {
  return <FormMessage error>
    <span>{message}</span>{' '}
    <button type="button" className="ln-action" onClick={onRetry}>{retryLabel}</button>
  </FormMessage>
}
