import { useEffect, useState } from 'react'
import {
  SHOW_HIDDEN_PRESETS_LABEL,
  setShowHiddenPresets,
  showHiddenPresets,
  subscribeShowHiddenPresets
} from './assistant-visibility'

/**
 * 「显示已隐藏的预置成员」开关的共享状态。同一份 localStorage 键 + 同一条
 * {@link import('./assistant-visibility').ASSISTANT_VISIBILITY_EVENT} 广播，所以任何一个露出面
 * 切换后，其余界面无需 prop drilling 就同步。
 *
 * 初值同步读存储（SSR 安全：没有 localStorage 时是默认关闭）；之后靠订阅更新。
 */
export function useShowHiddenPresets(): { showHidden: boolean; setShowHidden: (value: boolean) => void } {
  const [showHidden, setLocal] = useState<boolean>(() => showHiddenPresets())
  useEffect(() => {
    const unsubscribe = subscribeShowHiddenPresets(value => setLocal(value))
    setLocal(showHiddenPresets())
    return unsubscribe
  }, [])
  // 写入口只走存储层：它自己会广播回本 hook 的订阅，不用在这里再 setState 一次。
  const setShowHidden = (value: boolean) => setShowHiddenPresets(value)
  return { showHidden, setShowHidden }
}

/**
 * 复用现有 `.ln-toggle`（product.css:46）的整行开关，不新增全局 CSS。
 *
 * - `row`：标题 + 说明 + 开关，用于有横向空间的露出面（邀请助手、看板、右栏、会话列表）。
 * - `compact`：单行短文案，用于 200px 宽的助手名单栏（≤520px 时它会变成横向条）。
 * - `hiddenCount <= 0` 时不渲染：没有可恢复的成员就不摆一个无意义的开关。
 */
export function AssistantVisibilityToggle({ hiddenCount, disabled = false, variant = 'row', className = '' }: {
  hiddenCount: number; disabled?: boolean; variant?: 'row' | 'compact'; className?: string
}): React.JSX.Element | null {
  const { showHidden, setShowHidden } = useShowHiddenPresets()
  if (hiddenCount <= 0) return null
  const control = <button type="button" className="ln-toggle" role="switch" aria-checked={showHidden}
    aria-label={SHOW_HIDDEN_PRESETS_LABEL} title={SHOW_HIDDEN_PRESETS_LABEL} disabled={disabled}
    onClick={() => setShowHidden(!showHidden)}><i/></button>
  if (variant === 'compact') return <div className={`ln-assistant-visibility is-compact ${className}`.trim()} data-slot="assistant-visibility"
    style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
    <span style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, fontSize: 12, lineHeight: 1.6 }}>
      <span>{SHOW_HIDDEN_PRESETS_LABEL}</span>
      <small style={{ fontSize: 12, color: 'var(--ln-muted)' }}>{hiddenCount} 位从未使用，{showHidden ? '已显示' : '已隐藏'}</small>
    </span>{control}
  </div>
  return <div className={`ln-assistant-visibility ${className}`.trim()} data-slot="assistant-visibility"
    style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '8px 0' }}>
    <span style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
      <strong style={{ fontSize: 14, fontWeight: 550 }}>{SHOW_HIDDEN_PRESETS_LABEL}</strong>
      <small style={{ fontSize: 12, color: 'var(--ln-muted)' }}>{hiddenCount} 位从未使用过的预置助手{showHidden ? '现在会出现在名册里。' : '默认隐藏；打开后可重新选择或编辑。'}</small>
    </span>{control}
  </div>
}
