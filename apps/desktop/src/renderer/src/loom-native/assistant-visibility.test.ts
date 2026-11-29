import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ASSISTANT_VISIBILITY_EVENT,
  SHOW_HIDDEN_PRESETS_STORAGE_KEY,
  isHiddenLegacyPreset,
  setShowHiddenPresets,
  showHiddenPresets,
  splitVisibleAssistants,
  subscribeShowHiddenPresets,
  unusedLegacyPresets,
  visibleAssistants
} from './assistant-visibility'

/** 最小 localStorage 桩：够开发者选项/配额失败两种场景用，不依赖 jsdom。 */
const memoryStorage = (initial: Record<string, string> = {}) => {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    store,
    api: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value) },
      removeItem: (key: string) => { store.delete(key) }
    }
  }
}

// 模块内保留「写失败后本页生效值」和「最近一次已知值」；每个用例结束都成功写一次，
// 让内存副本清空、回到「以存储为准」，用例之间互不影响（也和服务端渲染行为一致）。
afterEach(() => {
  vi.stubGlobal('localStorage', memoryStorage().api)
  setShowHiddenPresets(false)
  vi.unstubAllGlobals()
})

describe('Core 的只读标记 fail-open：只把严格 true 当成已隐藏', () => {
  it('标记缺失、false、非布尔、非对象一律显示', () => {
    expect(isHiddenLegacyPreset({ isUnusedLegacyPreset: true })).toBe(true)
    expect(isHiddenLegacyPreset({ isUnusedLegacyPreset: false })).toBe(false)
    expect(isHiddenLegacyPreset({ isUnusedLegacyPreset: 'true' })).toBe(false)
    expect(isHiddenLegacyPreset({ isUnusedLegacyPreset: 1 })).toBe(false)
    expect(isHiddenLegacyPreset({ isUnusedLegacyPreset: null })).toBe(false)
    expect(isHiddenLegacyPreset({})).toBe(false)
    expect(isHiddenLegacyPreset({ displayName: 'Luoke' })).toBe(false)
    expect(isHiddenLegacyPreset(null)).toBe(false)
    expect(isHiddenLegacyPreset(undefined)).toBe(false)
    expect(isHiddenLegacyPreset('luoke')).toBe(false)
  })

  it('读取标记抛错时也按显示处理', () => {
    const broken = Object.defineProperty({ agentId: 'luoke' }, 'isUnusedLegacyPreset', {
      enumerable: true,
      get() { throw new Error('broken projection') }
    })
    expect(isHiddenLegacyPreset(broken)).toBe(false)
    expect(visibleAssistants([{ agentId: 'hanzi' }, broken as { agentId: string }], false).map(row => row.agentId))
      .toEqual(['hanzi', 'luoke'])
  })
})

describe('展示投影只筛展示数组，不改名册事实', () => {
  const agents = [
    { agentId: 'hanzi' },
    { agentId: 'luoke', isUnusedLegacyPreset: true },
    { agentId: 'muwa', isUnusedLegacyPreset: true },
    { agentId: 'linxi' }
  ]

  it('默认隐藏被标记的成员，入参数组、顺序与元素引用都不动', () => {
    const before = [...agents]
    const shown = visibleAssistants(agents, false)
    expect(shown.map(row => row.agentId)).toEqual(['hanzi', 'linxi'])
    expect(shown).not.toBe(agents)
    expect(shown[0]).toBe(agents[0])
    expect(agents).toEqual(before)
    expect(agents.map(row => row.agentId)).toEqual(['hanzi', 'luoke', 'muwa', 'linxi'])
  })

  it('开关打开后全量可见，顺序不变', () => {
    expect(visibleAssistants(agents, true).map(row => row.agentId)).toEqual(['hanzi', 'luoke', 'muwa', 'linxi'])
    expect(visibleAssistants(agents, true)).not.toBe(agents)
  })

  it('反投影给出被隐藏的成员本身', () => {
    expect(unusedLegacyPresets(agents).map(row => row.agentId)).toEqual(['luoke', 'muwa'])
    expect(unusedLegacyPresets([{ agentId: 'hanzi' }])).toEqual([])
  })
})

describe('名册投影 + 显式保留（助手页深链）', () => {
  const agents = [
    { agentId: 'hanzi' },
    { agentId: 'luoke', isUnusedLegacyPreset: true },
    { agentId: 'mianzhi', isUnusedLegacyPreset: true }
  ]

  it('默认把被标记的成员放进 hidden', () => {
    const split = splitVisibleAssistants(agents, { showHidden: false })
    expect(split.visible.map(row => row.agentId)).toEqual(['hanzi'])
    expect(split.hidden.map(row => row.agentId)).toEqual(['luoke', 'mianzhi'])
  })

  it('显式深链的助手即使被标记也留在 visible，且保持原位置', () => {
    const split = splitVisibleAssistants(agents, { showHidden: false, keepAgentIds: ['mianzhi'] })
    expect(split.visible.map(row => row.agentId)).toEqual(['hanzi', 'mianzhi'])
    expect(split.hidden.map(row => row.agentId)).toEqual(['luoke'])
  })

  it('开关打开时 hidden 为空', () => {
    const split = splitVisibleAssistants(agents, { showHidden: true })
    expect(split.hidden).toEqual([])
    expect(split.visible.map(row => row.agentId)).toEqual(['hanzi', 'luoke', 'mianzhi'])
  })
})

describe('开关的存储契约', () => {
  it('没有这个键时默认隐藏', () => {
    vi.stubGlobal('localStorage', memoryStorage().api)
    expect(showHiddenPresets()).toBe(false)
  })

  it('键存在时按存储值读回', () => {
    vi.stubGlobal('localStorage', memoryStorage({ [SHOW_HIDDEN_PRESETS_STORAGE_KEY]: 'true' }).api)
    expect(showHiddenPresets()).toBe(true)
    vi.stubGlobal('localStorage', memoryStorage({ [SHOW_HIDDEN_PRESETS_STORAGE_KEY]: 'false' }).api)
    expect(showHiddenPresets()).toBe(false)
  })

  it('认不出的值退回默认（隐藏）', () => {
    vi.stubGlobal('localStorage', memoryStorage({ [SHOW_HIDDEN_PRESETS_STORAGE_KEY]: 'yes' }).api)
    expect(showHiddenPresets()).toBe(false)
  })

  it('读失败时回到默认且不抛错', () => {
    vi.stubGlobal('localStorage', memoryStorage().api)
    expect(showHiddenPresets()).toBe(false)
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('storage disabled') },
      setItem: () => { throw new Error('storage disabled') },
      removeItem: () => { throw new Error('storage disabled') }
    })
    expect(showHiddenPresets()).toBe(false)
  })

  it('写失败时本页内存态继续生效，恢复可写后回到存储为准', () => {
    const { store, api } = memoryStorage()
    vi.stubGlobal('localStorage', { ...api, setItem: () => { throw new Error('quota') } })
    setShowHiddenPresets(true)
    expect(store.get(SHOW_HIDDEN_PRESETS_STORAGE_KEY)).toBeUndefined()
    expect(showHiddenPresets()).toBe(true)
    vi.stubGlobal('localStorage', api)
    setShowHiddenPresets(false)
    expect(store.get(SHOW_HIDDEN_PRESETS_STORAGE_KEY)).toBe('false')
    expect(showHiddenPresets()).toBe(false)
  })

  it('默认读的是当前开关：showHidden 缺省值跟着开关走', () => {
    vi.stubGlobal('localStorage', memoryStorage({ [SHOW_HIDDEN_PRESETS_STORAGE_KEY]: 'true' }).api)
    const agents = [{ agentId: 'hanzi' }, { agentId: 'luoke', isUnusedLegacyPreset: true }]
    expect(visibleAssistants(agents).map(row => row.agentId)).toEqual(['hanzi', 'luoke'])
  })
})

describe('开关变更广播给所有选择器界面', () => {
  it('通知同文档订阅者并派发 CustomEvent', () => {
    const dispatch = vi.fn()
    class TestCustomEvent {
      type: string
      detail: unknown
      constructor(type: string, init?: { detail?: unknown }) { this.type = type; this.detail = init?.detail }
    }
    vi.stubGlobal('window', { dispatchEvent: dispatch })
    vi.stubGlobal('CustomEvent', TestCustomEvent)
    vi.stubGlobal('localStorage', memoryStorage().api)
    const listener = vi.fn()
    const unsubscribe = subscribeShowHiddenPresets(listener)
    try {
      setShowHiddenPresets(true)
      expect(listener).toHaveBeenCalledWith(true)
      expect(dispatch).toHaveBeenCalledTimes(1)
      const event = dispatch.mock.calls[0][0] as { type: string; detail: { showHidden: boolean } }
      expect(event.type).toBe(ASSISTANT_VISIBILITY_EVENT)
      expect(event.detail).toEqual({ showHidden: true })
    } finally { unsubscribe() }
  })

  it('别的标签页改了键：以存储为准并通知', () => {
    const handlers = new Map<string, (event: { key: string | null }) => void>()
    vi.stubGlobal('window', {
      addEventListener: (type: string, handler: (event: { key: string | null }) => void) => { handlers.set(type, handler) },
      removeEventListener: (type: string) => { handlers.delete(type) },
      dispatchEvent: () => true
    })
    vi.stubGlobal('localStorage', memoryStorage({ [SHOW_HIDDEN_PRESETS_STORAGE_KEY]: 'true' }).api)
    const listener = vi.fn()
    const unsubscribe = subscribeShowHiddenPresets(listener)
    try {
      handlers.get('storage')?.({ key: SHOW_HIDDEN_PRESETS_STORAGE_KEY })
      expect(listener).toHaveBeenCalledWith(true)
      expect(handlers.has('storage')).toBe(true)
    } finally {
      unsubscribe()
      expect(handlers.has('storage')).toBe(false)
    }
  })

  it('取消订阅后不再收到通知', () => {
    vi.stubGlobal('localStorage', memoryStorage().api)
    const listener = vi.fn()
    const unsubscribe = subscribeShowHiddenPresets(listener)
    unsubscribe()
    setShowHiddenPresets(true)
    expect(listener).not.toHaveBeenCalled()
  })
})
