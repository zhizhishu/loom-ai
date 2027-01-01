// @vitest-environment happy-dom
import { act, useState, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VoiceDraft } from './VoiceDraft'
import type { SpeechRecognitionEventLike, SpeechSynthesisVoiceLike } from './voice-draft'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

class FakeRecognition {
  lang = ''
  continuous = false
  interimResults = false
  maxAlternatives = 0
  processLocally = false
  onstart: ((event?: unknown) => void) | null = null
  onresult: ((event: SpeechRecognitionEventLike) => void) | null = null
  onerror: ((event: { error?: string }) => void) | null = null
  onend: ((event?: unknown) => void) | null = null
  start = vi.fn()
  stop = vi.fn()
  abort = vi.fn()

  emitStart(): void {
    this.onstart?.()
  }

  emitResult(event: SpeechRecognitionEventLike): void {
    this.onresult?.(event)
  }

  emitError(code?: string): void {
    this.onerror?.({ error: code })
  }

  emitEnd(): void {
    this.onend?.()
  }
}

const originalWindow = new Map<string, PropertyDescriptor | undefined>()
let originalMediaDevices: PropertyDescriptor | undefined
let mediaDevicesTouched = false

function setWindowValue(key: string, value: unknown): void {
  if (!originalWindow.has(key)) originalWindow.set(key, Object.getOwnPropertyDescriptor(window, key))
  Object.defineProperty(window, key, { configurable: true, writable: true, value })
}

function restoreWindow(): void {
  for (const [key, descriptor] of originalWindow) {
    if (descriptor) Object.defineProperty(window, key, descriptor)
    else delete (window as unknown as Record<string, unknown>)[key]
  }
  originalWindow.clear()
  if (mediaDevicesTouched) {
    if (originalMediaDevices) Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
    else delete (navigator as unknown as Record<string, unknown>).mediaDevices
    mediaDevicesTouched = false
  }
}

function installRecognition(options: {
  available?: (input: { langs: string[]; processLocally: boolean }) => Promise<string> | string
  refuseLocal?: boolean
} = {}) {
  const instances: FakeRecognition[] = []
  class Recognition extends FakeRecognition {
    constructor() {
      super()
      if (options.refuseLocal) {
        Object.defineProperty(this, 'processLocally', {
          configurable: true,
          get: () => false,
          set: () => undefined
        })
      }
      instances.push(this)
    }
  }
  Object.assign(Recognition, { available: options.available ?? (async () => 'available') })
  setWindowValue('SpeechRecognition', Recognition)
  return instances
}

function installSpeech(voices: SpeechSynthesisVoiceLike[] = [], options: { rejectVoice?: 'ignore' | 'throw' } = {}) {
  const utterances: FakeUtterance[] = []
  const voiceListeners = new Set<() => void>()
  class FakeUtterance {
    text: string
    lang = ''
    private storedVoice: SpeechSynthesisVoiceLike | null = null
    onend: ((event?: unknown) => void) | null = null
    onerror: ((event?: unknown) => void) | null = null
    constructor(text = '') {
      this.text = text
      utterances.push(this)
    }

    get voice(): SpeechSynthesisVoiceLike | null {
      return this.storedVoice
    }

    set voice(value: SpeechSynthesisVoiceLike | null) {
      if (options.rejectVoice === 'throw') throw new Error('voice rejected')
      if (options.rejectVoice === 'ignore') return
      this.storedVoice = value
    }
  }
  const synth = {
    speak: vi.fn(),
    cancel: vi.fn(),
    getVoices: vi.fn(() => voices),
    speaking: false,
    pending: false,
    addEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === 'voiceschanged') voiceListeners.add(listener)
    }),
    removeEventListener: vi.fn((type: string, listener: () => void) => {
      if (type === 'voiceschanged') voiceListeners.delete(listener)
    })
  }
  setWindowValue('SpeechSynthesisUtterance', FakeUtterance)
  setWindowValue('speechSynthesis', synth)
  return {
    utterances,
    synth,
    emitVoicesChanged: () => {
      for (const listener of voiceListeners) listener()
    }
  }
}

function installMediaSpies() {
  const getUserMedia = vi.fn()
  const getDisplayMedia = vi.fn()
  try {
    originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    mediaDevicesTouched = true
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia, getDisplayMedia }
    })
  } catch {
    mediaDevicesTouched = false
  }
  const mediaRecorder = vi.fn()
  setWindowValue('MediaRecorder', mediaRecorder)
  return { getUserMedia, getDisplayMedia, mediaRecorder }
}

let host: HTMLDivElement
let root: Root
let mounted = false

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  mounted = true
})

afterEach(() => {
  unmountRoot()
  host.remove()
  restoreWindow()
  vi.restoreAllMocks()
})

function render(node: ReactElement): void {
  act(() => {
    root.render(node)
  })
}

function unmountRoot(): void {
  if (!mounted) return
  act(() => root.unmount())
  mounted = false
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

function matchingButtons(label: string): HTMLButtonElement[] {
  return [...host.querySelectorAll('button')].filter(element => {
    const text = element.getAttribute('aria-label') ?? ''
    return text.includes(label) || (element.textContent ?? '').includes(label)
  })
}

function button(label: string): HTMLButtonElement | undefined {
  return matchingButtons(label)[0]
}

function click(element?: HTMLElement | null): void {
  if (!element) throw new Error('Missing control')
  act(() => {
    element.click()
  })
}

function resultEvent(text: string, isFinal: boolean, resultIndex = 0): SpeechRecognitionEventLike {
  return { resultIndex, results: [{ 0: { transcript: text }, isFinal }] }
}

function Harness({ reply, disabled, onTextSpy }: { reply?: string; disabled?: boolean; onTextSpy?: (value: string) => void }) {
  const [draft, setDraft] = useState('')
  return <>
    <input aria-label="draft" value={draft} onChange={event => setDraft(event.target.value)} />
    <VoiceDraft reply={reply} disabled={disabled} onText={value => {
      onTextSpy?.(value)
      setDraft(current => current + value)
    }} />
  </>
}

describe('VoiceDraft capability gating', () => {
  it('renders nothing when browser speech capabilities are unsupported', () => {
    setWindowValue('SpeechRecognition', undefined)
    setWindowValue('webkitSpeechRecognition', undefined)
    setWindowValue('speechSynthesis', undefined)
    setWindowValue('SpeechSynthesisUtterance', undefined)
    render(<VoiceDraft onText={vi.fn()} reply="公开答复" />)
    expect(host.innerHTML).toBe('')
  })

  it('keeps dictation disabled while local availability is unconfirmed', async () => {
    let resolveAvailable!: (value: string) => void
    installRecognition({ available: () => new Promise<string>(resolve => { resolveAvailable = resolve }) })
    render(<Harness onTextSpy={vi.fn()} />)
    await flush()
    expect(button('开始听写')?.disabled).toBe(true)
    expect(host.textContent).toContain('正在确认本机听写能力')

    await act(async () => { resolveAvailable('available') })
    await flush()
    expect(button('开始听写')?.disabled).toBe(false)
  })

  it('keeps dictation disabled when only downloadable or unavailable recognition exists', async () => {
    installRecognition({ available: async () => 'downloadable' })
    render(<Harness onTextSpy={vi.fn()} />)
    await flush()
    expect(button('开始听写')?.disabled).toBe(true)
    expect(host.textContent).toContain('无法确认本机听写，已禁用听写。')
    click(button('开始听写'))
    expect(host.textContent).not.toContain('使用语音前请确认')
  })

  it('hides the play control without speech synthesis but keeps a disabled dictation reason', async () => {
    installRecognition({ available: async () => 'unavailable' })
    setWindowValue('speechSynthesis', undefined)
    setWindowValue('SpeechSynthesisUtterance', undefined)
    render(<VoiceDraft onText={vi.fn()} reply="公开答复" />)
    await flush()
    expect(button('朗读答复')).toBeUndefined()
    expect(button('开始听写')?.disabled).toBe(true)
  })

  it('hides read control and states honestly when only remote or unknown voices exist', async () => {
    installSpeech([
      { name: 'remote-zh', lang: 'zh-CN', localService: false },
      { name: 'unknown-zh', lang: 'zh-CN' }
    ])
    render(<VoiceDraft onText={vi.fn()} reply="公开答复" />)
    await flush()
    expect(button('朗读答复')).toBeUndefined()
    expect(host.textContent).toContain('没有可用的本机朗读声音，已禁用朗读。')
  })

  it('enables read only after a local voice actually appears via voiceschanged', async () => {
    const voices: SpeechSynthesisVoiceLike[] = [{ name: 'remote-zh', lang: 'zh-CN', localService: false }]
    const speech = installSpeech(voices)
    render(<VoiceDraft onText={vi.fn()} reply="公开答复" />)
    await flush()
    expect(button('朗读答复')).toBeUndefined()
    expect(host.textContent).toContain('没有可用的本机朗读声音，已禁用朗读。')

    voices.push({ name: 'local-zh', lang: 'zh-CN', localService: true })
    act(() => { speech.emitVoicesChanged() })
    expect(button('朗读答复')).toBeDefined()
    expect(host.textContent).not.toContain('没有可用的本机朗读声音，已禁用朗读。')
  })
})

describe('VoiceDraft dictation consent and editable draft', () => {
  it('requires explicit consent, appends only finalized segments to the editable input, and never records or sends', async () => {
    const instances = installRecognition()
    const media = installMediaSpies()
    const onText = vi.fn()
    render(<Harness onTextSpy={onText} />)
    await flush()

    click(button('开始听写'))
    expect(instances).toHaveLength(0)
    expect(host.textContent).toContain('使用语音前请确认')
    expect(host.textContent).toContain('不保存录音、不截屏、不自动发送')
    expect(host.textContent).toContain('不把录音发到系统云服务')

    click(button('允许使用语音'))
    expect(instances).toHaveLength(1)
    expect(instances[0]!.processLocally).toBe(true)
    expect(instances[0]!.start).toHaveBeenCalledTimes(1)
    expect(button('停止听写')).toBeDefined()
    expect(button('挂断')).toBeDefined()

    act(() => { instances[0]!.emitStart() })
    const input = host.querySelector('input') as HTMLInputElement
    act(() => { instances[0]!.emitResult(resultEvent('你', false)) })
    expect(input.value).toBe('')
    expect(onText).not.toHaveBeenCalled()

    act(() => { instances[0]!.emitResult(resultEvent('你好', true)) })
    expect(input.value).toBe('你好')
    expect(onText).toHaveBeenLastCalledWith('你好')
    expect(onText).toHaveBeenCalledTimes(1)

    act(() => {
      instances[0]!.emitResult({
        resultIndex: 1,
        results: [
          { 0: { transcript: '你好' }, isFinal: true },
          { 0: { transcript: '世界' }, isFinal: true }
        ]
      })
    })
    expect(input.value).toBe('你好世界')
    expect(onText).toHaveBeenLastCalledWith('世界')
    expect(onText).toHaveBeenCalledTimes(2)
    expect(input.readOnly).toBe(false)
    expect(input.disabled).toBe(false)
    expect(host.querySelector('form')).toBeNull()
    expect(media.getUserMedia).not.toHaveBeenCalled()
    expect(media.getDisplayMedia).not.toHaveBeenCalled()
    expect(media.mediaRecorder).not.toHaveBeenCalled()

    click(button('挂断'))
    expect(instances[0]!.abort).toHaveBeenCalled()
    expect(instances[0]!.stop).toHaveBeenCalled()
    expect(button('开始听写')).toBeDefined()
    act(() => { instances[0]!.emitResult(resultEvent('迟到', true, 2)) })
    expect(input.value).toBe('你好世界')
  })

  it('keeps the same finalized text valid in two separate dictation turns', async () => {
    const instances = installRecognition()
    const onText = vi.fn()
    render(<Harness onTextSpy={onText} />)
    await flush()
    click(button('开始听写'))
    click(button('允许使用语音'))
    act(() => { instances[0]!.emitResult(resultEvent('对', false)) })
    expect(onText).not.toHaveBeenCalled()
    act(() => { instances[0]!.emitResult(resultEvent('对', true)) })
    expect(onText).toHaveBeenCalledTimes(1)
    expect(onText).toHaveBeenLastCalledWith('对')
    click(button('挂断'))

    click(button('开始听写'))
    expect(instances).toHaveLength(2)
    act(() => { instances[1]!.emitResult(resultEvent('对', true)) })
    expect(onText).toHaveBeenCalledTimes(2)
    expect(onText).toHaveBeenLastCalledWith('对')
    expect((host.querySelector('input') as HTMLInputElement).value).toBe('对对')
  })

  it('disables dictation with an honest hint when the browser refuses processLocally', async () => {
    const instances = installRecognition({ refuseLocal: true })
    render(<Harness onTextSpy={vi.fn()} />)
    await flush()
    click(button('开始听写'))
    click(button('允许使用语音'))
    expect(instances).toHaveLength(1)
    expect(instances[0]!.start).not.toHaveBeenCalled()
    expect(host.textContent).toContain('无法确认本机听写，已禁用听写。')
    expect(button('开始听写')?.disabled).toBe(true)
  })

  it('cleans up on permission denial and asks for consent again on retry', async () => {
    const instances = installRecognition()
    render(<Harness onTextSpy={vi.fn()} />)
    await flush()
    click(button('开始听写'))
    click(button('允许使用语音'))
    act(() => { instances[0]!.emitError('not-allowed') })
    expect(host.textContent).toContain('麦克风权限被拒绝，已停止语音。')
    expect(instances[0]!.abort).toHaveBeenCalled()
    expect(button('开始听写')).toBeDefined()

    click(button('开始听写'))
    expect(instances).toHaveLength(1)
    expect(host.textContent).toContain('使用语音前请确认')
    click(button('允许使用语音'))
    expect(instances).toHaveLength(2)
    expect(instances[1]!.start).toHaveBeenCalledTimes(1)
  })
})

describe('VoiceDraft manual reply playback', () => {
  it('plays only on click with a local voice and barge-in stops only its own playback', async () => {
    const instances = installRecognition()
    const { utterances, synth } = installSpeech([
      { name: 'remote-zh', lang: 'zh-CN', localService: false },
      { name: 'local-zh', lang: 'zh-CN', localService: true }
    ])
    render(<Harness reply="本轮公开答复" onTextSpy={vi.fn()} />)
    await flush()
    expect(synth.speak).not.toHaveBeenCalled()

    click(button('朗读答复'))
    expect(synth.speak).not.toHaveBeenCalled()
    expect(host.textContent).toContain('使用语音前请确认')
    click(button('允许使用语音'))
    expect(utterances).toHaveLength(1)
    expect(utterances[0]!.text).toBe('本轮公开答复')
    expect(utterances[0]!.voice?.name).toBe('local-zh')
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(synth.speak).toHaveBeenCalledWith(utterances[0])
    expect(button('停止朗读')).toBeDefined()
    expect(host.textContent).toContain('正在朗读本轮公开答复。')

    click(button('开始听写'))
    expect(instances).toHaveLength(1)
    expect(instances[0]!.start).toHaveBeenCalledTimes(1)
    expect(synth.cancel).toHaveBeenCalledTimes(1)
    expect(button('停止朗读')).toBeUndefined()
    expect(button('停止听写')).toBeDefined()
    expect(host.querySelector('input')?.value ?? '').toBe('')

    click(button('朗读答复'))
    expect(instances[0]!.abort).toHaveBeenCalled()
    expect(utterances).toHaveLength(2)
    expect(utterances[1]!.text).toBe('本轮公开答复')
  })

  it('disables read with an honest hint when the system rejects the local voice assignment', async () => {
    installSpeech([{ name: 'local-zh', lang: 'zh-CN', localService: true }], { rejectVoice: 'ignore' })
    render(<Harness reply="本轮公开答复" onTextSpy={vi.fn()} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    expect(host.textContent).toContain('无法使用本机朗读声音，已禁用朗读。')
    expect(button('朗读答复')).toBeUndefined()
  })

  it('does not preempt a busy shared channel and retries after it frees up', async () => {
    const { synth } = installSpeech([{ name: 'local-zh', lang: 'zh-CN', localService: true }])
    synth.speaking = true
    render(<Harness reply="本轮公开答复" onTextSpy={vi.fn()} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    expect(host.textContent).toContain('朗读通道正忙，未抢占其他播放。')
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(synth.speak).not.toHaveBeenCalled()
    expect(button('朗读答复')).toBeDefined()

    synth.speaking = false
    click(button('朗读答复'))
    expect(synth.speak).toHaveBeenCalledTimes(1)
    expect(synth.cancel).not.toHaveBeenCalled()
  })

  it('does not call shared cancel when idle, but cancels only its own active playback', async () => {
    const { synth } = installSpeech([{ name: 'local-zh', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="旧答复" onTextSpy={onText} />)
    await flush()
    render(<Harness reply="新答复" onTextSpy={onText} />)
    expect(synth.cancel).not.toHaveBeenCalled()

    click(button('朗读答复'))
    click(button('允许使用语音'))
    expect(synth.speak).toHaveBeenCalledTimes(1)
    expect(synth.cancel).not.toHaveBeenCalled()
    click(button('停止朗读'))
    expect(synth.cancel).toHaveBeenCalledTimes(1)
    expect(button('停止朗读')).toBeUndefined()
  })

  it('stops old own playback on reply change and ignores stale utterance callbacks', async () => {
    installRecognition()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="旧答复" onTextSpy={onText} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    expect(utterances).toHaveLength(1)
    const staleEnd = utterances[0]!.onend
    expect(button('停止朗读')).toBeDefined()

    render(<Harness reply="新答复" onTextSpy={onText} />)
    expect(synth.cancel).toHaveBeenCalledTimes(1)
    expect(button('朗读答复')).toBeDefined()
    expect(button('停止朗读')).toBeUndefined()
    expect(synth.speak).toHaveBeenCalledTimes(1)
    act(() => { staleEnd?.() })
    expect(button('朗读答复')).toBeDefined()

    click(button('朗读答复'))
    expect(utterances).toHaveLength(2)
    expect(utterances[1]!.text).toBe('新答复')
  })

  it('cleans up repeated clicks without duplicate utterances and resets on disabled', async () => {
    installRecognition()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    render(<Harness reply="答复" onTextSpy={vi.fn()} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    expect(utterances).toHaveLength(1)
    click(button('停止朗读'))
    expect(button('停止朗读')).toBeUndefined()
    click(button('朗读答复'))
    expect(utterances).toHaveLength(2)
    click(button('停止朗读'))
    const play = button('朗读答复')
    act(() => {
      play?.click()
      play?.click()
    })
    expect(utterances).toHaveLength(3)
    expect(synth.speak).toHaveBeenCalledTimes(3)
    expect(button('停止朗读')).toBeUndefined()
    click(button('朗读答复'))
    expect(utterances).toHaveLength(4)
    render(<Harness reply="答复" disabled onTextSpy={vi.fn()} />)
    expect(synth.cancel).toHaveBeenCalled()
    expect(button('朗读答复')?.disabled).toBe(true)
    expect(button('开始听写')?.disabled).toBe(true)
  })

  it('unmount aborts active recognition and cancels active playback', async () => {
    const instances = installRecognition()
    const { synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    render(<Harness reply="答复" onTextSpy={vi.fn()} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    expect(synth.speak).toHaveBeenCalledTimes(1)
    unmountRoot()
    expect(synth.cancel).toHaveBeenCalledTimes(1)

    root = createRoot(host)
    mounted = true
    render(<Harness onTextSpy={vi.fn()} />)
    await flush()
    click(button('开始听写'))
    click(button('允许使用语音'))
    expect(instances).toHaveLength(1)
    unmountRoot()
    expect(instances[0]!.abort).toHaveBeenCalled()
    expect(instances[0]!.stop).toHaveBeenCalled()
  })
})

describe('VoiceDraft opt-in auto-continue replies', () => {
  it('stays manual by default and never speaks newly arriving answers without explicit opt-in', async () => {
    installRecognition()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness onTextSpy={onText} />)
    await flush()
    expect(synth.speak).not.toHaveBeenCalled()
    render(<Harness reply="第一轮回答" onTextSpy={onText} />)
    expect(synth.speak).not.toHaveBeenCalled()
    expect(utterances).toHaveLength(0)
    render(<Harness reply="第二轮回答" onTextSpy={onText} />)
    expect(synth.speak).not.toHaveBeenCalled()
    expect(button('自动续读回答')).toBeDefined()
  })

  it('requires explicit consent, does not read the current answer on opt-in, then reads only newer answers locally', async () => {
    installRecognition()
    const { utterances, synth } = installSpeech([
      { name: 'remote', lang: 'zh-CN', localService: false },
      { name: 'local', lang: 'zh-CN', localService: true }
    ])
    const onText = vi.fn()
    render(<Harness reply="当前回答" onTextSpy={onText} />)
    await flush()
    click(button('自动续读回答'))
    expect(host.textContent).toContain('使用语音前请确认')
    expect(synth.speak).not.toHaveBeenCalled()
    click(button('允许使用语音'))
    expect(button('停止自动续读')).toBeDefined()
    expect(button('停止自动续读')?.getAttribute('aria-pressed')).toBe('true')
    expect(synth.speak).not.toHaveBeenCalled()
    expect(utterances).toHaveLength(0)

    render(<Harness reply="新回答" onTextSpy={onText} />)
    expect(utterances).toHaveLength(1)
    expect(utterances[0]!.text).toBe('新回答')
    expect(utterances[0]!.voice?.name).toBe('local')
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(synth.speak).toHaveBeenCalledTimes(1)

    render(<Harness reply="更新回答" onTextSpy={onText} />)
    expect(synth.cancel).toHaveBeenCalledTimes(1)
    expect(utterances).toHaveLength(2)
    expect(utterances[1]!.text).toBe('更新回答')
  })

  it('does not interrupt active dictation and keeps the answer for manual playback', async () => {
    const instances = installRecognition()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness onTextSpy={onText} />)
    await flush()
    click(button('开始听写'))
    click(button('允许使用语音'))
    click(button('自动续读回答'))
    expect(button('停止自动续读')).toBeDefined()
    render(<Harness reply="听写期间到达" onTextSpy={onText} />)
    expect(synth.speak).not.toHaveBeenCalled()
    expect(instances[0]!.abort).not.toHaveBeenCalled()
    expect(button('停止听写')).toBeDefined()
    click(button('朗读答复'))
    expect(instances[0]!.abort).toHaveBeenCalled()
    expect(utterances).toHaveLength(1)
    expect(utterances[0]!.text).toBe('听写期间到达')
  })

  it('barge-in, hang-up, disabled, unmount and disappearing local voice all release own auto playback', async () => {
    const instances = installRecognition()
    const speech = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="一" onTextSpy={onText} />)
    await flush()
    click(button('自动续读回答'))
    click(button('允许使用语音'))
    render(<Harness reply="二" onTextSpy={onText} />)
    expect(speech.utterances).toHaveLength(1)
    expect(button('停止朗读')).toBeDefined()

    click(button('开始听写'))
    expect(speech.synth.cancel).toHaveBeenCalledTimes(1)
    expect(button('停止朗读')).toBeUndefined()
    click(button('挂断'))
    expect(button('自动续读回答')).toBeDefined()

    render(<Harness reply="三" onTextSpy={onText} />)
    expect(speech.synth.speak).toHaveBeenCalledTimes(1)
    click(button('自动续读回答'))
    render(<Harness reply="四" onTextSpy={onText} />)
    expect(speech.utterances).toHaveLength(2)
    expect(button('停止自动续读')).toBeDefined()
    render(<Harness reply="四" disabled onTextSpy={onText} />)
    expect(speech.synth.cancel).toHaveBeenCalledTimes(2)
    expect(button('停止自动续读')?.disabled).toBe(true)

    render(<Harness reply="四" onTextSpy={onText} />)
    render(<Harness reply="五" onTextSpy={onText} />)
    expect(speech.utterances).toHaveLength(3)
    speech.synth.getVoices.mockReturnValue([{ name: 'remote', lang: 'zh-CN', localService: false }])
    act(() => { speech.emitVoicesChanged() })
    expect(speech.synth.cancel).toHaveBeenCalledTimes(3)
    expect(button('自动续读回答')).toBeUndefined()
    expect(host.textContent).toContain('没有可用的本机朗读声音，已禁用朗读。')

    speech.synth.getVoices.mockReturnValue([{ name: 'local', lang: 'zh-CN', localService: true }])
    act(() => { speech.emitVoicesChanged() })
    click(button('自动续读回答'))
    render(<Harness reply="六" onTextSpy={onText} />)
    expect(speech.utterances).toHaveLength(4)
    unmountRoot()
    expect(speech.synth.cancel).toHaveBeenCalledTimes(4)
  })

  it('keeps hang-up available for a waiting auto-continue session even while disabled, and needs a fresh opt-in afterwards', async () => {
    installRecognition()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="当前回答" onTextSpy={onText} />)
    await flush()
    click(button('自动续读回答'))
    click(button('允许使用语音'))
    expect(button('停止自动续读')).toBeDefined()
    expect(synth.speak).not.toHaveBeenCalled()
    expect(matchingButtons('挂断')).toHaveLength(1)
    expect(button('挂断')?.disabled).toBe(false)

    render(<Harness reply="当前回答" disabled onTextSpy={onText} />)
    expect(button('停止自动续读')?.disabled).toBe(true)
    expect(matchingButtons('挂断')).toHaveLength(1)
    expect(button('挂断')?.disabled).toBe(false)

    synth.speaking = true
    click(button('挂断'))
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(button('挂断')).toBeUndefined()
    expect(button('自动续读回答')).toBeDefined()
    synth.speaking = false

    render(<Harness reply="下一条回答" onTextSpy={onText} />)
    expect(utterances).toHaveLength(0)
    expect(synth.speak).not.toHaveBeenCalled()

    click(button('自动续读回答'))
    expect(utterances).toHaveLength(0)
    expect(button('停止自动续读')).toBeDefined()
    render(<Harness reply="恢复后的新回答" onTextSpy={onText} />)
    expect(utterances).toHaveLength(1)
    expect(utterances[0]!.text).toBe('恢复后的新回答')
    expect(synth.speak).toHaveBeenCalledTimes(1)
  })

  it('shows a single hang-up control beside the existing stop controls while auto-continue is reading', async () => {
    installRecognition()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="一" onTextSpy={onText} />)
    await flush()
    click(button('自动续读回答'))
    click(button('允许使用语音'))
    render(<Harness reply="二" onTextSpy={onText} />)
    expect(utterances).toHaveLength(1)
    expect(matchingButtons('挂断')).toHaveLength(1)
    expect(matchingButtons('停止自动续读')).toHaveLength(1)
    expect(matchingButtons('停止朗读')).toHaveLength(1)

    click(button('挂断'))
    expect(synth.cancel).toHaveBeenCalledTimes(1)
    expect(button('挂断')).toBeUndefined()
    expect(button('停止自动续读')).toBeUndefined()
    expect(button('停止朗读')).toBeUndefined()
    expect(button('自动续读回答')).toBeDefined()

    render(<Harness reply="三" onTextSpy={onText} />)
    expect(utterances).toHaveLength(1)
    expect(synth.speak).toHaveBeenCalledTimes(1)
  })

  it('hides the auto-continue entry without an explicitly local voice', async () => {
    installSpeech([{ name: 'remote', lang: 'zh-CN', localService: false }])
    render(<Harness reply="回答" onTextSpy={vi.fn()} />)
    await flush()
    expect(button('自动续读回答')).toBeUndefined()
  })
})

describe('VoiceDraft opt-in reply arrival invitation', () => {
  it('stays silent by default and shows accept/decline only for replies arriving after explicit opt-in', async () => {
    installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="当前回答" onTextSpy={onText} />)
    await flush()
    expect(button('邀请我听答复')).toBeDefined()
    expect(button('接听')).toBeUndefined()
    expect(button('拒绝')).toBeUndefined()

    click(button('邀请我听答复'))
    expect(button('接听')).toBeUndefined()
    expect(host.textContent).toContain('使用语音前请确认')
    click(button('取消'))
    expect(button('邀请我听答复')).toBeDefined()
    render(<Harness reply="未开启时到达" onTextSpy={onText} />)
    expect(button('接听')).toBeUndefined()

    click(button('邀请我听答复'))
    click(button('允许使用语音'))
    expect(button('停止邀请我听')).toBeDefined()
    expect(button('停止邀请我听')?.getAttribute('aria-pressed')).toBe('true')
    expect(button('接听')).toBeUndefined()
    render(<Harness reply="新到的答复" onTextSpy={onText} />)
    expect(button('接听')).toBeDefined()
    expect(button('拒绝')).toBeDefined()
    expect(matchingButtons('挂断')).toHaveLength(1)
    expect(button('挂断')?.disabled).toBe(false)
  })

  it('discards pending invitation consent when the local voice goes away, even before voiceschanged', async () => {
    const local = { name: 'local', lang: 'zh-CN', localService: true }
    const speech = installSpeech([local])
    const onText = vi.fn()
    render(<Harness reply="当前答复" onTextSpy={onText} />)
    await flush()
    click(button('邀请我听答复'))
    speech.synth.getVoices.mockReturnValue([])
    act(() => { speech.emitVoicesChanged() })
    expect(button('允许使用语音')).toBeUndefined()
    speech.synth.getVoices.mockReturnValue([local])
    act(() => { speech.emitVoicesChanged() })
    click(button('邀请我听答复'))
    speech.synth.getVoices.mockReturnValue([])
    click(button('允许使用语音'))
    expect(button('接听')).toBeUndefined()
    speech.synth.getVoices.mockReturnValue([local])
    act(() => { speech.emitVoicesChanged() })
    render(<Harness reply="恢复后的答复" onTextSpy={onText} />)
    expect(button('接听')).toBeUndefined()
    click(button('邀请我听答复'))
    expect(button('允许使用语音')).toBeDefined()
    expect(speech.synth.speak).not.toHaveBeenCalled()
    expect(onText).not.toHaveBeenCalled()
  })

  it('reads only after manual accept, goes through the original consent gate, and never starts dictation or sends', async () => {
    const instances = installRecognition()
    const media = installMediaSpies()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="一" onTextSpy={onText} />)
    await flush()
    click(button('邀请我听答复'))
    expect(host.textContent).toContain('使用语音前请确认')
    expect(synth.speak).not.toHaveBeenCalled()
    click(button('允许使用语音'))
    expect(synth.speak).not.toHaveBeenCalled()
    render(<Harness reply="待听答复" onTextSpy={onText} />)
    expect(synth.speak).not.toHaveBeenCalled()
    expect(utterances).toHaveLength(0)
    expect(instances).toHaveLength(0)

    const accept = button('接听')!
    act(() => { accept.click(); accept.click() })
    expect(utterances).toHaveLength(1)
    expect(utterances[0]!.text).toBe('待听答复')
    expect(utterances[0]!.voice?.name).toBe('local')
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(button('接听')).toBeUndefined()
    expect(instances).toHaveLength(0)
    expect(media.getUserMedia).not.toHaveBeenCalled()
    expect(host.querySelector('form')).toBeNull()
    expect(onText).not.toHaveBeenCalled()
  })

  it('decline clears without reading and the next reply replaces the old invitation', async () => {
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="一" onTextSpy={onText} />)
    await flush()
    click(button('邀请我听答复'))
    click(button('允许使用语音'))
    render(<Harness reply="旧邀请答复" onTextSpy={onText} />)
    expect(button('接听')).toBeDefined()
    click(button('拒绝'))
    expect(button('接听')).toBeUndefined()
    expect(button('拒绝')).toBeUndefined()
    expect(synth.speak).not.toHaveBeenCalled()
    expect(button('停止邀请我听')).toBeDefined()

    render(<Harness reply="旧邀请答复   " onTextSpy={onText} />)
    expect(button('接听')).toBeUndefined()
    expect(button('拒绝')).toBeUndefined()
    expect(synth.speak).not.toHaveBeenCalled()

    render(<Harness reply="更新答复" onTextSpy={onText} />)
    expect(button('接听')).toBeDefined()
    click(button('接听'))
    expect(utterances).toHaveLength(1)
    expect(utterances[0]!.text).toBe('更新答复')
    expect(utterances[0]!.voice?.name).toBe('local')
    expect(button('接听')).toBeUndefined()
  })

  it('hang-up, disabled, losing local voice and auto-continue all clear invitations and stay mutually exclusive', async () => {
    const speech = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="一" onTextSpy={onText} />)
    await flush()
    click(button('邀请我听答复'))
    click(button('允许使用语音'))
    render(<Harness reply="二" onTextSpy={onText} />)
    expect(button('接听')).toBeDefined()
    render(<Harness reply="二" disabled onTextSpy={onText} />)
    expect(button('接听')).toBeUndefined()
    render(<Harness reply="二" onTextSpy={onText} />)
    expect(button('接听')).toBeUndefined()
    render(<Harness reply="二之后" onTextSpy={onText} />)
    expect(button('接听')).toBeDefined()
    click(button('挂断'))
    expect(button('接听')).toBeUndefined()
    expect(button('邀请我听答复')).toBeDefined()

    click(button('邀请我听答复'))
    expect(button('接听')).toBeUndefined()
    render(<Harness reply="三" onTextSpy={onText} />)
    expect(button('接听')).toBeDefined()
    click(button('自动续读回答'))
    expect(speech.utterances).toHaveLength(0)
    expect(speech.synth.speak).not.toHaveBeenCalled()
    expect(button('停止自动续读')).toBeDefined()
    expect(button('停止邀请我听')).toBeUndefined()
    expect(button('接听')).toBeUndefined()
    render(<Harness reply="四" onTextSpy={onText} />)
    expect(speech.utterances).toHaveLength(1)
    expect(speech.utterances[0]!.text).toBe('四')
    expect(button('接听')).toBeUndefined()

    click(button('邀请我听答复'))
    expect(button('停止邀请我听')).toBeDefined()
    expect(button('停止自动续读')).toBeUndefined()
    expect(speech.synth.cancel).toHaveBeenCalled()
    render(<Harness reply="五" onTextSpy={onText} />)
    expect(button('接听')).toBeDefined()
    expect(speech.utterances).toHaveLength(1)
    speech.synth.getVoices.mockReturnValue([{ name: 'remote', lang: 'zh-CN', localService: false }])
    act(() => { speech.emitVoicesChanged() })
    expect(button('接听')).toBeUndefined()
    expect(button('邀请我听答复')).toBeUndefined()
    expect(host.textContent).toContain('没有可用的本机朗读声音，已禁用朗读。')
  })
})

describe('VoiceDraft one-click voice reply relay', () => {
  it('offers one relay entry only after normal playback end and enters local dictation only on click', async () => {
    const instances = installRecognition()
    const media = installMediaSpies()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="本轮公开答复" onTextSpy={onText} />)
    await flush()
    expect(button('一键语音回复')).toBeUndefined()

    click(button('朗读答复'))
    click(button('允许使用语音'))
    expect(utterances).toHaveLength(1)
    expect(button('一键语音回复')).toBeUndefined()
    expect(instances).toHaveLength(0)

    act(() => { utterances[0]!.onend?.() })
    expect(matchingButtons('一键语音回复')).toHaveLength(1)
    expect(button('开始听写')).toBeUndefined()
    expect(host.textContent).toContain('本轮答复已读完，可点击一键语音回复。')
    expect(instances).toHaveLength(0)
    expect((host.querySelector('input') as HTMLInputElement).value).toBe('')
    expect(synth.speak).toHaveBeenCalledTimes(1)

    click(button('一键语音回复'))
    expect(instances).toHaveLength(1)
    expect(instances[0]!.processLocally).toBe(true)
    expect(instances[0]!.start).toHaveBeenCalledTimes(1)
    expect(button('一键语音回复')).toBeUndefined()
    expect(button('停止听写')).toBeDefined()

    act(() => { instances[0]!.emitStart() })
    act(() => { instances[0]!.emitResult(resultEvent('我接着说', false)) })
    expect((host.querySelector('input') as HTMLInputElement).value).toBe('')
    act(() => { instances[0]!.emitResult(resultEvent('我接着说', true)) })
    expect((host.querySelector('input') as HTMLInputElement).value).toBe('我接着说')
    expect(onText).toHaveBeenLastCalledWith('我接着说')
    expect(host.querySelector('form')).toBeNull()
    expect(media.getUserMedia).not.toHaveBeenCalled()
    expect(media.getDisplayMedia).not.toHaveBeenCalled()
    expect(media.mediaRecorder).not.toHaveBeenCalled()
    expect(synth.cancel).not.toHaveBeenCalled()

    click(button('挂断'))
    expect(button('一键语音回复')).toBeUndefined()
    expect(button('开始听写')).toBeDefined()
    expect((host.querySelector('input') as HTMLInputElement).value).toBe('我接着说')
  })

  it('keeps one explicit barge-in control that interrupts own playback to continue speaking into the draft', async () => {
    const instances = installRecognition()
    const media = installMediaSpies()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    render(<Harness reply="正在朗读的答复" onTextSpy={vi.fn()} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    expect(utterances).toHaveLength(1)
    expect(button('一键语音回复')).toBeUndefined()
    expect(matchingButtons('开始听写')).toHaveLength(1)
    expect(button('开始听写')?.getAttribute('aria-label')).toContain('打断朗读并开始听写')
    expect(button('开始听写')?.textContent).toContain('打断朗读并开始听写')

    click(button('开始听写'))
    expect(synth.cancel).toHaveBeenCalledTimes(1)
    expect(button('停止朗读')).toBeUndefined()
    expect(button('一键语音回复')).toBeUndefined()
    expect(instances).toHaveLength(1)
    expect(instances[0]!.start).toHaveBeenCalledTimes(1)

    act(() => { instances[0]!.emitResult(resultEvent('接着说', true)) })
    expect((host.querySelector('input') as HTMLInputElement).value).toBe('接着说')
    expect(host.querySelector('form')).toBeNull()
    expect(media.getUserMedia).not.toHaveBeenCalled()
    click(button('挂断'))
  })

  it('never shows the relay entry after a speak error, explicit stop or stale callbacks', async () => {
    const instances = installRecognition()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    render(<Harness reply="答复" onTextSpy={vi.fn()} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    expect(utterances).toHaveLength(1)
    const failedEnd = utterances[0]!.onend
    act(() => { utterances[0]!.onerror?.() })
    act(() => { failedEnd?.() })
    expect(button('一键语音回复')).toBeUndefined()
    expect(host.textContent).toContain('朗读失败，已停止。')
    expect(instances).toHaveLength(0)

    click(button('朗读答复'))
    expect(utterances).toHaveLength(2)
    const stoppedEnd = utterances[1]!.onend
    click(button('停止朗读'))
    act(() => { stoppedEnd?.() })
    expect(button('一键语音回复')).toBeUndefined()
    expect(synth.cancel).toHaveBeenCalledTimes(1)
    expect(instances).toHaveLength(0)
  })

  it('clears the relay entry on reply change and hang-up and ignores late end events', async () => {
    installRecognition()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    render(<Harness reply="旧答复" onTextSpy={vi.fn()} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    const oldEnd = utterances[0]!.onend
    act(() => { oldEnd?.() })
    expect(button('一键语音回复')).toBeDefined()

    render(<Harness reply="新答复" onTextSpy={vi.fn()} />)
    expect(button('一键语音回复')).toBeUndefined()
    act(() => { oldEnd?.() })
    expect(button('一键语音回复')).toBeUndefined()

    click(button('朗读答复'))
    expect(utterances).toHaveLength(2)
    const newEnd = utterances[1]!.onend
    act(() => { newEnd?.() })
    expect(button('一键语音回复')).toBeDefined()
    click(button('挂断'))
    expect(button('一键语音回复')).toBeUndefined()
    act(() => { newEnd?.() })
    expect(button('一键语音回复')).toBeUndefined()

    click(button('朗读答复'))
    expect(utterances).toHaveLength(3)
    const staleAfterHangup = utterances[2]!.onend
    click(button('挂断'))
    act(() => { staleAfterHangup?.() })
    expect(button('一键语音回复')).toBeUndefined()
    expect(synth.cancel).toHaveBeenCalledTimes(1)
  })

  it('clears the relay entry on disable and unmount without passive recording or revival', async () => {
    const instances = installRecognition()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="答复" onTextSpy={onText} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    act(() => { utterances[0]!.onend?.() })
    expect(button('一键语音回复')).toBeDefined()

    render(<Harness reply="答复" disabled onTextSpy={onText} />)
    expect(button('一键语音回复')).toBeUndefined()
    render(<Harness reply="答复" onTextSpy={onText} />)
    expect(button('一键语音回复')).toBeUndefined()
    expect(instances).toHaveLength(0)

    click(button('朗读答复'))
    expect(utterances).toHaveLength(2)
    const staleEnd = utterances[1]!.onend
    unmountRoot()
    expect(synth.cancel).toHaveBeenCalledTimes(1)
    act(() => { staleEnd?.() })
    expect(instances).toHaveLength(0)
  })

  it('never starts dictation from a stale relay callback after hang-up, reply change or disable/re-enable', async () => {
    const instances = installRecognition()
    const { utterances } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="答复" onTextSpy={onText} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    act(() => { utterances[0]!.onend?.() })
    const afterHangup = button('一键语音回复')!
    click(button('挂断'))
    click(afterHangup)
    expect(button('一键语音回复')).toBeUndefined()
    expect(instances).toHaveLength(0)

    click(button('朗读答复'))
    expect(utterances).toHaveLength(2)
    act(() => { utterances[1]!.onend?.() })
    const afterReplyChange = button('一键语音回复')!
    render(<Harness reply="新答复" onTextSpy={onText} />)
    click(afterReplyChange)
    expect(button('一键语音回复')).toBeUndefined()
    expect(instances).toHaveLength(0)

    click(button('朗读答复'))
    expect(utterances).toHaveLength(3)
    act(() => { utterances[2]!.onend?.() })
    const afterDisable = button('一键语音回复')!
    render(<Harness reply="新答复" disabled onTextSpy={onText} />)
    render(<Harness reply="新答复" onTextSpy={onText} />)
    click(afterDisable)
    expect(button('一键语音回复')).toBeUndefined()
    expect(instances).toHaveLength(0)
  })

  it('never revives the relay entry across a scope remount or from old-scope late events', async () => {
    const instances = installRecognition()
    const { utterances, synth } = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    const renderScope = (scope: string, reply: string) => {
      render(<div key={scope}><Harness reply={reply} onTextSpy={onText} /></div>)
    }
    renderScope('scope-a', '答复')
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    const firstEnd = utterances[0]!.onend
    act(() => { firstEnd?.() })
    expect(button('一键语音回复')).toBeDefined()

    renderScope('scope-b', '答复')
    expect(button('一键语音回复')).toBeUndefined()
    act(() => { firstEnd?.() })
    expect(button('一键语音回复')).toBeUndefined()
    expect(instances).toHaveLength(0)

    click(button('朗读答复'))
    click(button('允许使用语音'))
    expect(utterances).toHaveLength(2)
    const oldScopeEnd = utterances[1]!.onend
    renderScope('scope-c', '答复')
    expect(synth.cancel).toHaveBeenCalledTimes(1)
    expect(button('一键语音回复')).toBeUndefined()
    act(() => { oldScopeEnd?.() })
    expect(button('一键语音回复')).toBeUndefined()
    expect(instances).toHaveLength(0)

    unmountRoot()
    act(() => { oldScopeEnd?.() })
    expect(instances).toHaveLength(0)
  })

  it('hides the relay entry without local dictation or local voice and never revives it when the voice returns', async () => {
    installRecognition({ available: async () => 'downloadable' })
    const unconfirmedSpeech = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    render(<Harness reply="答复" onTextSpy={vi.fn()} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    act(() => { unconfirmedSpeech.utterances[0]!.onend?.() })
    expect(button('一键语音回复')).toBeUndefined()
    expect(host.textContent).toContain('无法确认本机听写，已禁用听写。')
    unmountRoot()

    root = createRoot(host)
    mounted = true
    installRecognition()
    const speech = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    render(<Harness reply="答复" onTextSpy={vi.fn()} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    act(() => { speech.utterances[0]!.onend?.() })
    expect(button('一键语音回复')).toBeDefined()
    speech.synth.getVoices.mockReturnValue([{ name: 'remote', lang: 'zh-CN', localService: false }])
    act(() => { speech.emitVoicesChanged() })
    expect(button('一键语音回复')).toBeUndefined()
    expect(host.textContent).toContain('没有可用的本机朗读声音，已禁用朗读。')
    speech.synth.getVoices.mockReturnValue([{ name: 'local', lang: 'zh-CN', localService: true }])
    act(() => { speech.emitVoicesChanged() })
    expect(button('一键语音回复')).toBeUndefined()
    expect(button('朗读答复')).toBeDefined()
  })

  it('does not show the relay entry without local voices or without local dictation support', async () => {
    installRecognition()
    const remoteSpeech = installSpeech([{ name: 'remote', lang: 'zh-CN', localService: false }])
    render(<Harness reply="答复" onTextSpy={vi.fn()} />)
    await flush()
    expect(button('朗读答复')).toBeUndefined()
    expect(button('一键语音回复')).toBeUndefined()
    expect(remoteSpeech.utterances).toHaveLength(0)
    unmountRoot()

    root = createRoot(host)
    mounted = true
    setWindowValue('SpeechRecognition', undefined)
    setWindowValue('webkitSpeechRecognition', undefined)
    const localSpeech = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    render(<Harness reply="答复" onTextSpy={vi.fn()} />)
    await flush()
    click(button('朗读答复'))
    click(button('允许使用语音'))
    act(() => { localSpeech.utterances[0]!.onend?.() })
    expect(button('一键语音回复')).toBeUndefined()
  })

  it('keeps invitation and continuous auto-continue distinct while offering the relay after their normal playback end', async () => {
    installRecognition()
    const speech = installSpeech([{ name: 'local', lang: 'zh-CN', localService: true }])
    const onText = vi.fn()
    render(<Harness reply="当前回答" onTextSpy={onText} />)
    await flush()
    click(button('自动续读回答'))
    click(button('允许使用语音'))
    expect(button('停止自动续读')?.getAttribute('aria-pressed')).toBe('true')
    render(<Harness reply="自动新回答" onTextSpy={onText} />)
    expect(speech.utterances).toHaveLength(1)
    expect(button('一键语音回复')).toBeUndefined()
    act(() => { speech.utterances[0]!.onend?.() })
    expect(matchingButtons('一键语音回复')).toHaveLength(1)
    expect(host.textContent).toContain('本轮答复已读完，可点击一键语音回复。')
    expect(button('停止自动续读')?.getAttribute('aria-pressed')).toBe('true')
    expect(button('接听')).toBeUndefined()
    expect(button('拒绝')).toBeUndefined()

    click(button('邀请我听答复'))
    expect(button('停止邀请我听')?.getAttribute('aria-pressed')).toBe('true')
    expect(button('停止自动续读')).toBeUndefined()
    expect(button('一键语音回复')).toBeUndefined()
    render(<Harness reply="邀请新回答" onTextSpy={onText} />)
    expect(button('接听')).toBeDefined()
    expect(button('一键语音回复')).toBeUndefined()
    click(button('接听'))
    expect(speech.utterances).toHaveLength(2)
    expect(button('一键语音回复')).toBeUndefined()
    act(() => { speech.utterances[1]!.onend?.() })
    expect(button('一键语音回复')).toBeDefined()
    expect(host.textContent).toContain('本轮答复已读完，可点击一键语音回复。')
    expect(button('停止邀请我听')?.getAttribute('aria-pressed')).toBe('true')
    expect(button('自动续读回答')).toBeDefined()
    expect(button('接听')).toBeUndefined()
  })
})
