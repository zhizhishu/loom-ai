/**
 * 助手名册的「展示投影」：Core 会把从未使用过的旧预置（luoke / muwa / mianzhi / qilu 四位）
 * 标成 `isUnusedLegacyPreset: true`，界面默认不摆它们；用户打开开关后照常可见、可选中编辑。
 *
 * 三条纪律：
 * - **fail-open**：标记缺失、不是布尔、或读取时抛错（坏 getter / 代理）一律当成「要显示」。
 *   这里只认严格 `=== true`，绝不把「没读到」说成「该隐藏」。
 * - **展示投影不改事实**：`visibleAssistants` 只 filter 出展示数组，入参数组、顺序、元素引用都不动。
 *   名册之外的用途（重名检查、member_order 排序、历史、审批人查找）继续用全量 agents。
 * - **开关失败静默降级**：localStorage 读不到就是默认（隐藏）；写不进去时本页内存态继续生效，
 *   不弹错、不把用户刚点的那下吞回去。
 *
 * 该文件不依赖 React：`workspace-search.ts` / `mention-completion.ts` 这类渲染期调用的纯函数
 * 直接读存储现值；需要跟着开关重渲染的组件用 `AssistantVisibilityToggle.tsx` 的 hook。
 */

export const SHOW_HIDDEN_PRESETS_STORAGE_KEY = 'loom.assistant.showHiddenPresets.v1'
/** 同一文档内广播用的事件名；`detail = { showHidden: boolean }`。 */
export const ASSISTANT_VISIBILITY_EVENT = 'loom:assistant-visibility-change'
export const SHOW_HIDDEN_PRESETS_LABEL = '显示已隐藏的预置成员'

const DEFAULT_SHOW_HIDDEN_PRESETS = false

/** 本页写存储失败时生效的值；null 表示「以存储为准」。 */
let memoryValue: boolean | null = null
/** 会话内最近一次已知值：读存储抛错时用它兜底，首会话就是默认 false。 */
let lastKnown = DEFAULT_SHOW_HIDDEN_PRESETS
const listeners = new Set<(value: boolean) => void>()

/**
 * Core 的只读标记：只有严格 `true` 才算「已隐藏」。字段缺失、`false`、非布尔、
 * own-property 读取抛错，全部按「显示」处理。
 *
 * 用 `Object.hasOwn` + 断言读取，而不是直接写 `agent.isUnusedLegacyPreset`：contracts 里的
 * `isUnusedLegacyPreset?: boolean` 与这里并行落地，两种先后顺序下这段都能编译。
 */
export function isHiddenLegacyPreset(agent: unknown): boolean {
  try {
    if (agent === null || typeof agent !== 'object') return false
    if (!Object.hasOwn(agent, 'isUnusedLegacyPreset')) return false
    return (agent as { isUnusedLegacyPreset?: unknown }).isUnusedLegacyPreset === true
  } catch { return false }
}

/** 当前开关：默认关闭（隐藏）。读存储失败就在会话内最近一次已知值上退，绝不抛错。 */
export function showHiddenPresets(): boolean {
  if (memoryValue !== null) return memoryValue
  let raw: string | null = null
  try {
    if (typeof localStorage === 'undefined') return lastKnown
    raw = localStorage.getItem(SHOW_HIDDEN_PRESETS_STORAGE_KEY)
  } catch { return lastKnown }
  const value = raw === 'true' ? true : raw === 'false' ? false : DEFAULT_SHOW_HIDDEN_PRESETS
  lastKnown = value
  return value
}

/**
 * 改开关：先记本页值，再尽力写 localStorage，最后广播。
 * 写失败只影响「下次启动能不能记住」，本页内存态照常生效，不报错也不回滚。
 */
export function setShowHiddenPresets(value: boolean): void {
  const next = value === true
  lastKnown = next
  memoryValue = null
  try {
    if (typeof localStorage === 'undefined') throw new Error('no-browser-storage')
    localStorage.setItem(SHOW_HIDDEN_PRESETS_STORAGE_KEY, next ? 'true' : 'false')
  } catch { memoryValue = next }
  notify(next)
}

/**
 * 订阅开关。同一文档靠模块级监听 + {@link ASSISTANT_VISIBILITY_EVENT} 广播；
 * 别的标签页改了这个键靠 `storage` 事件——此时以存储为准，丢掉本页写失败时的临时值。
 */
export function subscribeShowHiddenPresets(listener: (value: boolean) => void): () => void {
  listeners.add(listener)
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== SHOW_HIDDEN_PRESETS_STORAGE_KEY && event.key !== null) return
    memoryValue = null
    listener(showHiddenPresets())
  }
  try {
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('storage', onStorage)
  } catch { /* 没有 window 时只靠同一文档的广播 */ }
  return () => {
    listeners.delete(listener)
    try {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') window.removeEventListener('storage', onStorage)
    } catch { /* 卸载失败不影响开关本身 */ }
  }
}

/**
 * 展示投影：返回新的数组，元素引用与顺序都不变，入参一个都不改。
 * `showHidden` 缺省时读当前开关（渲染期调用的纯函数用它，组件则显式传自己订阅到的值）。
 */
export function visibleAssistants<T>(agents: readonly T[], showHidden: boolean = showHiddenPresets()): T[] {
  if (showHidden) return [...agents]
  return agents.filter(agent => !isHiddenLegacyPreset(agent))
}

/** 反投影：被标记为「从未使用的旧预置」的成员本身。用于「N 位已隐藏」与开关出现条件。 */
export function unusedLegacyPresets<T>(agents: readonly T[]): T[] {
  return agents.filter(agent => isHiddenLegacyPreset(agent))
}

/**
 * 名册投影 + 显式保留：`keepAgentIds` 里的成员即使被标记也留在 visible。
 * 助手页用它避免「正在编辑的助手被默认隐藏后，名单里看不见自己在改谁」。
 */
export function splitVisibleAssistants<T extends { agentId: string }>(
  agents: readonly T[],
  options: { showHidden: boolean; keepAgentIds?: readonly string[] }
): { visible: T[]; hidden: T[] } {
  const keep = new Set(options.keepAgentIds ?? [])
  const visible: T[] = []
  const hidden: T[] = []
  for (const agent of agents) {
    if (!isHiddenLegacyPreset(agent) || options.showHidden || keep.has(agent.agentId)) visible.push(agent)
    else hidden.push(agent)
  }
  return { visible, hidden }
}

function notify(value: boolean): void {
  for (const listener of [...listeners]) {
    try { listener(value) } catch { /* 某个订阅者出错不连累其它界面 */ }
  }
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(ASSISTANT_VISIBILITY_EVENT, { detail: { showHidden: value } }))
    }
  } catch { /* 广播失败不影响开关本身 */ }
}
