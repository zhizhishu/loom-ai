import { describe, expect, it, vi } from 'vitest'
import { VoiceSession, type VoiceSessionEvents } from './voice-session'
import type { SpeechRecognitionEventLike, SpeechSynthesisVoiceLike } from './voice-draft'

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

function makeHost(options: {
  available?: (input: { langs: string[]; processLocally: boolean }) => Promise<string> | string
  refuseLocal?: boolean
  voices?: SpeechSynthesisVoiceLike[]
  rejectVoice?: 'throw' | 'ignore'
} = {}) {
  const recognitions: FakeRecognition[] = []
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
      recognitions.push(this)
    }
  }
  if (options.available) Object.assign(Recognition, { available: options.available })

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
  const utterances: FakeUtterance[] = []
  const synth = {
    speak: vi.fn(),
    cancel: vi.fn(),
    getVoices: vi.fn(() => options.voices ?? []),
    speaking: false,
    pending: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }
  const host = {
    SpeechRecognition: Recognition,
    SpeechSynthesisUtterance: FakeUtterance,
    speechSynthesis: synth
  }
  return { host, recognitions, utterances, synth }
}

function makeEvents() {
  const calls = {
    start: vi.fn(),
    final: vi.fn(),
    end: vi.fn(),
    error: vi.fn(),
    speaking: vi.fn(),
    speakEnd: vi.fn(),
    speakError: vi.fn()
  }
  const handlers: VoiceSessionEvents = {
    onDictationStart: calls.start,
    onDictationFinal: calls.final,
    onDictationEnd: calls.end,
    onDictationError: calls.error,
    onSpeakingChange: calls.speaking,
    onSpeakEnd: calls.speakEnd,
    onSpeakError: calls.speakError
  }
  return { calls, handlers }
}

const interim = (text: string): SpeechRecognitionEventLike => ({
  resultIndex: 0,
  results: [{ 0: { transcript: text }, isFinal: false }]
})
const final = (text: string): SpeechRecognitionEventLike => ({
  resultIndex: 0,
  results: [{ 0: { transcript: text }, isFinal: true }]
})

describe('VoiceSession local dictation', () => {
  it('fails closed when the browser instance does not retain processLocally', () => {
    const { host, recognitions } = makeHost({ available: async () => 'available', refuseLocal: true })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)

    expect(session.startDictation('zh-CN')).toBe('unconfirmed')
    expect(recognitions).toHaveLength(1)
    expect(recognitions[0]!.start).not.toHaveBeenCalled()
    expect(recognitions[0]!.abort).toHaveBeenCalled()
    expect(calls.start).not.toHaveBeenCalled()
    expect(session.isDictating).toBe(false)
  })

  it('starts configured local recognition and reports start', () => {
    const { host, recognitions } = makeHost({ available: async () => 'available' })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)

    expect(session.startDictation('en')).toBe('started')
    const recognition = recognitions[0]!
    expect(recognition.processLocally).toBe(true)
    expect(recognition.lang).toBe('en-US')
    expect(recognition.continuous).toBe(true)
    expect(recognition.interimResults).toBe(true)
    expect(recognition.maxAlternatives).toBe(1)
    expect(recognition.start).toHaveBeenCalledTimes(1)
    expect(session.isDictating).toBe(true)

    recognition.emitStart()
    expect(calls.start).toHaveBeenCalledTimes(1)
  })

  it('emits only each new finalized segment once and never interim text', () => {
    const { host, recognitions } = makeHost({ available: async () => 'available' })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)
    session.startDictation('zh-CN')
    const recognition = recognitions[0]!

    recognition.emitResult(interim('你'))
    expect(calls.final).not.toHaveBeenCalled()
    recognition.emitResult(final('你好'))
    expect(calls.final).toHaveBeenCalledWith('你好')
    expect(calls.final).toHaveBeenCalledTimes(1)
    recognition.emitResult(final('你好'))
    expect(calls.final).toHaveBeenCalledTimes(1)
    recognition.emitResult({
      resultIndex: 1,
      results: [
        { 0: { transcript: '你好' }, isFinal: true },
        { 0: { transcript: '世界' }, isFinal: true }
      ]
    })
    expect(calls.final).toHaveBeenLastCalledWith('世界')
    expect(calls.final).toHaveBeenCalledTimes(2)
    recognition.emitResult(interim('后来'))
    expect(calls.final).toHaveBeenCalledTimes(2)
  })

  it('cleans up on permission denial and ignores later callbacks', () => {
    const { host, recognitions } = makeHost({ available: async () => 'available' })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)
    session.startDictation('zh-CN')
    const recognition = recognitions[0]!

    recognition.emitError('not-allowed')
    expect(calls.error).toHaveBeenCalledWith('permission')
    expect(calls.end).toHaveBeenCalledTimes(1)
    expect(recognition.abort).toHaveBeenCalled()
    expect(recognition.stop).toHaveBeenCalled()
    expect(recognition.onresult).toBeNull()
    expect(session.isDictating).toBe(false)

    recognition.emitResult(final('迟到'))
    recognition.emitEnd()
    expect(calls.final).not.toHaveBeenCalled()
    expect(calls.end).toHaveBeenCalledTimes(1)
  })

  it('treats no-speech as a quiet end and aborted as ignored cleanup', () => {
    const { host, recognitions } = makeHost({ available: async () => 'available' })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)
    session.startDictation('zh-CN')
    recognitions[0]!.emitError('no-speech')
    expect(calls.error).not.toHaveBeenCalled()
    expect(calls.end).toHaveBeenCalledTimes(1)
    expect(session.isDictating).toBe(false)

    session.startDictation('zh-CN')
    recognitions[1]!.emitError('aborted')
    expect(calls.error).not.toHaveBeenCalled()
    expect(calls.end).toHaveBeenCalledTimes(2)
    expect(session.isDictating).toBe(false)
  })

  it('repeated starts abort the old recognition and ignore its callbacks', () => {
    const { host, recognitions } = makeHost({ available: async () => 'available' })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)
    expect(session.startDictation('zh-CN')).toBe('started')
    expect(session.startDictation('zh-CN')).toBe('started')
    expect(recognitions).toHaveLength(2)
    expect(recognitions[0]!.abort).toHaveBeenCalled()
    expect(recognitions[0]!.stop).toHaveBeenCalled()

    recognitions[0]!.emitResult(final('旧'))
    expect(calls.final).not.toHaveBeenCalled()
    recognitions[1]!.emitResult(final('新'))
    expect(calls.final).toHaveBeenLastCalledWith('新')
  })

  it('stopDictation detaches handlers and aborts without emitting end', () => {
    const { host, recognitions } = makeHost({ available: async () => 'available' })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)
    session.startDictation('zh-CN')
    const recognition = recognitions[0]!
    session.stopDictation()
    expect(recognition.abort).toHaveBeenCalled()
    expect(recognition.stop).toHaveBeenCalled()
    expect(recognition.onresult).toBeNull()
    expect(session.isDictating).toBe(false)
    recognition.emitResult(final('迟到'))
    recognition.emitEnd()
    expect(calls.final).not.toHaveBeenCalled()
    expect(calls.end).not.toHaveBeenCalled()
  })
})

describe('VoiceSession manual reply playback', () => {
  it('speaks with an explicitly local voice and does not call shared cancel on first speak', () => {
    const voices: SpeechSynthesisVoiceLike[] = [
      { name: 'remote', lang: 'zh-CN', localService: false },
      { name: 'local', lang: 'zh-CN', localService: true }
    ]
    const { host, utterances, synth } = makeHost({ voices })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)

    expect(synth.speak).not.toHaveBeenCalled()
    expect(session.speakReply('本轮公开答复', 'zh-CN')).toBe('started')
    expect(utterances).toHaveLength(1)
    expect(utterances[0]!.text).toBe('本轮公开答复')
    expect(utterances[0]!.lang).toBe('zh-CN')
    expect(utterances[0]!.voice?.name).toBe('local')
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(synth.speak).toHaveBeenCalledWith(utterances[0])
    expect(calls.speaking).toHaveBeenLastCalledWith(true)
    expect(session.isSpeaking).toBe(true)

    utterances[0]!.onend?.()
    expect(calls.speaking).toHaveBeenLastCalledWith(false)
    expect(session.isSpeaking).toBe(false)
  })

  it('refuses to read when no explicitly local voice exists', () => {
    const { host, utterances, synth } = makeHost({
      voices: [
        { name: 'remote', lang: 'zh-CN', localService: false },
        { name: 'unknown', lang: 'zh-CN' }
      ]
    })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)

    expect(session.speakReply('答复', 'zh-CN')).toBe('no-local-voice')
    expect(utterances).toHaveLength(0)
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(synth.speak).not.toHaveBeenCalled()
    expect(calls.speaking).not.toHaveBeenCalled()
    expect(session.isSpeaking).toBe(false)
  })

  it('refuses to read when the system voice assignment is ignored or throws', () => {
    for (const rejectVoice of ['ignore', 'throw'] as const) {
      const { host, utterances, synth } = makeHost({
        voices: [{ name: 'local', lang: 'zh-CN', localService: true }],
        rejectVoice
      })
      const { calls, handlers } = makeEvents()
      const session = new VoiceSession(host, handlers)

      expect(session.speakReply('答复', 'zh-CN')).toBe('voice-rejected')
      expect(utterances).toHaveLength(1)
      expect(utterances[0]!.voice).toBeNull()
      expect(synth.cancel).not.toHaveBeenCalled()
      expect(synth.speak).not.toHaveBeenCalled()
      expect(calls.speaking).not.toHaveBeenCalled()
      expect(session.isSpeaking).toBe(false)
    }
  })

  it('does not preempt another shared-channel player', () => {
    const { host, utterances, synth } = makeHost({
      voices: [{ name: 'local', lang: 'zh-CN', localService: true }]
    })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)
    synth.speaking = true
    expect(session.speakReply('答复', 'zh-CN')).toBe('busy')
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(synth.speak).not.toHaveBeenCalled()
    expect(utterances).toHaveLength(0)
    expect(calls.speaking).not.toHaveBeenCalled()

    synth.speaking = false
    synth.pending = true
    expect(session.speakReply('答复', 'zh-CN')).toBe('busy')
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(synth.speak).not.toHaveBeenCalled()

    synth.pending = false
    expect(session.speakReply('答复', 'zh-CN')).toBe('started')
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(synth.speak).toHaveBeenCalledTimes(1)
  })

  it('stops own playback when dictation starts or a recognition result barges in', () => {
    const { host, recognitions, utterances, synth } = makeHost({
      available: async () => 'available',
      voices: [{ name: 'local', lang: 'zh-CN', localService: true }]
    })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)

    expect(session.speakReply('第一段', 'zh-CN')).toBe('started')
    expect(session.isSpeaking).toBe(true)
    session.startDictation('zh-CN')
    expect(synth.cancel).toHaveBeenCalledTimes(1)
    expect(calls.speaking).toHaveBeenLastCalledWith(false)
    expect(session.isSpeaking).toBe(false)
    expect(session.isDictating).toBe(true)

    expect(session.speakReply('第二段', 'zh-CN')).toBe('started')
    expect(session.isSpeaking).toBe(true)
    recognitions[0]!.emitResult(final('抢话'))
    expect(calls.speaking).toHaveBeenLastCalledWith(false)
    expect(session.isSpeaking).toBe(false)
    expect(calls.final).toHaveBeenLastCalledWith('抢话')
    expect(utterances).toHaveLength(2)
    expect(synth.cancel).toHaveBeenCalledTimes(2)
  })

  it('repeated playback cancels only the old own utterance and ignores stale callbacks', () => {
    const { host, utterances, synth } = makeHost({ voices: [{ name: 'local', lang: 'zh-CN', localService: true }] })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)

    expect(session.speakReply('旧答复', 'zh-CN')).toBe('started')
    const staleEnd = utterances[0]!.onend
    expect(session.speakReply('新答复', 'zh-CN')).toBe('started')
    expect(synth.cancel).toHaveBeenCalledTimes(1)
    expect(utterances).toHaveLength(2)
    expect(calls.speaking).toHaveBeenLastCalledWith(true)

    staleEnd?.()
    expect(session.isSpeaking).toBe(true)
    expect(calls.speaking).toHaveBeenLastCalledWith(true)

    utterances[1]!.onerror?.()
    expect(calls.speaking).toHaveBeenLastCalledWith(false)
    expect(calls.speakError).toHaveBeenCalledTimes(1)
    expect(session.isSpeaking).toBe(false)
  })

  it('stopSpeaking cancels only when clearing its own utterance and ignores late callbacks', () => {
    const { host, utterances, synth } = makeHost({ voices: [] })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)
    session.stopSpeaking()
    expect(synth.cancel).not.toHaveBeenCalled()

    expect(session.speakReply('答复', 'zh-CN')).toBe('no-local-voice')
    expect(synth.cancel).not.toHaveBeenCalled()

    const withLocal = makeHost({ voices: [{ name: 'local', lang: 'zh-CN', localService: true }] })
    const localEvents = makeEvents()
    const localSession = new VoiceSession(withLocal.host, localEvents.handlers)
    expect(localSession.speakReply('答复', 'zh-CN')).toBe('started')
    const staleEnd = withLocal.utterances[0]!.onend
    localSession.stopSpeaking()
    expect(withLocal.synth.cancel).toHaveBeenCalledTimes(1)
    expect(localEvents.calls.speaking).toHaveBeenLastCalledWith(false)
    expect(localSession.isSpeaking).toBe(false)
    const before = localEvents.calls.speaking.mock.calls.length
    localSession.stopSpeaking()
    staleEnd?.()
    expect(localEvents.calls.speaking.mock.calls.length).toBe(before)
    expect(withLocal.synth.cancel).toHaveBeenCalledTimes(1)
    expect(localSession.speakReply('   ', 'zh-CN')).toBe('error')
    expect(withLocal.synth.cancel).toHaveBeenCalledTimes(1)
  })

  it('emits onSpeakEnd only for the normal end of the current utterance', () => {
    const { host, utterances, synth } = makeHost({ voices: [{ name: 'local', lang: 'zh-CN', localService: true }] })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)

    expect(session.speakReply('正常读完', 'zh-CN')).toBe('started')
    const naturalEnd = utterances[0]!.onend
    utterances[0]!.onend?.()
    expect(calls.speakEnd).toHaveBeenCalledTimes(1)
    expect(calls.speakEnd).toHaveBeenLastCalledWith('正常读完')
    expect(calls.speaking).toHaveBeenLastCalledWith(false)
    expect(session.isSpeaking).toBe(false)
    expect(synth.cancel).not.toHaveBeenCalled()

    naturalEnd?.()
    expect(calls.speakEnd).toHaveBeenCalledTimes(1)
  })

  it('does not emit onSpeakEnd on stop, error, replacement or dispose', () => {
    const { host, utterances } = makeHost({ voices: [{ name: 'local', lang: 'zh-CN', localService: true }] })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)

    expect(session.speakReply('被停止', 'zh-CN')).toBe('started')
    const stoppedEnd = utterances[0]!.onend
    session.stopSpeaking()
    stoppedEnd?.()
    expect(calls.speakEnd).not.toHaveBeenCalled()

    expect(session.speakReply('出错', 'zh-CN')).toBe('started')
    const erroredEnd = utterances[1]!.onend
    utterances[1]!.onerror?.()
    erroredEnd?.()
    expect(calls.speakEnd).not.toHaveBeenCalled()

    expect(session.speakReply('旧答复', 'zh-CN')).toBe('started')
    const replacedEnd = utterances[2]!.onend
    expect(session.speakReply('新答复', 'zh-CN')).toBe('started')
    replacedEnd?.()
    expect(calls.speakEnd).not.toHaveBeenCalled()
    utterances[3]!.onend?.()
    expect(calls.speakEnd).toHaveBeenCalledTimes(1)
    expect(calls.speakEnd).toHaveBeenLastCalledWith('新答复')

    expect(session.speakReply('卸载', 'zh-CN')).toBe('started')
    const disposedEnd = utterances[4]!.onend
    session.dispose()
    disposedEnd?.()
    expect(calls.speakEnd).toHaveBeenCalledTimes(1)
  })

  it('dispose stops both resources and rejects later work', () => {
    const { host, recognitions, synth } = makeHost({
      available: async () => 'available',
      voices: [{ name: 'local', lang: 'zh-CN', localService: true }]
    })
    const { handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)
    session.startDictation('zh-CN')
    expect(session.speakReply('答复', 'zh-CN')).toBe('started')
    const recognition = recognitions[0]!
    session.dispose()
    expect(recognition.abort).toHaveBeenCalled()
    expect(recognition.stop).toHaveBeenCalled()
    expect(synth.cancel).toHaveBeenCalledTimes(1)
    expect(session.isDictating).toBe(false)
    expect(session.isSpeaking).toBe(false)
    expect(session.startDictation('zh-CN')).toBe('disposed')
    expect(session.speakReply('答复', 'zh-CN')).toBe('disposed')
  })
})

describe('VoiceSession playback ownership and re-entry', () => {
  it('clears speaking on natural end, error and throw so the next playback does not preempt', () => {
    const voices: SpeechSynthesisVoiceLike[] = [{ name: 'local', lang: 'zh-CN', localService: true }]
    const { host, utterances, synth } = makeHost({ voices })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)

    expect(session.speakReply('自然结束', 'zh-CN')).toBe('started')
    utterances[0]!.onend?.()
    expect(session.isSpeaking).toBe(false)
    synth.speaking = true
    expect(session.speakReply('再次朗读', 'zh-CN')).toBe('busy')
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(utterances).toHaveLength(1)

    synth.speaking = false
    expect(session.speakReply('出错结束', 'zh-CN')).toBe('started')
    utterances[1]!.onerror?.()
    expect(session.isSpeaking).toBe(false)
    synth.speaking = true
    expect(session.speakReply('再试', 'zh-CN')).toBe('busy')
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(utterances).toHaveLength(2)

    synth.speaking = false
    synth.speak.mockImplementationOnce(() => { throw new Error('shared channel failed') })
    expect(session.speakReply('抛出', 'zh-CN')).toBe('error')
    expect(session.isSpeaking).toBe(false)
    expect(calls.speaking).toHaveBeenLastCalledWith(false)
    synth.speaking = true
    expect(session.speakReply('最后', 'zh-CN')).toBe('busy')
    expect(synth.cancel).not.toHaveBeenCalled()
  })

  it('stale owned cleanup does not clear the current utterance or speaking flag', () => {
    const { host, utterances, synth } = makeHost({
      voices: [{ name: 'local', lang: 'zh-CN', localService: true }]
    })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)

    expect(session.speakReply('第一段', 'zh-CN')).toBe('started')
    const staleEnd = utterances[0]!.onend
    const staleError = utterances[0]!.onerror
    expect(session.speakReply('第二段', 'zh-CN')).toBe('started')
    staleEnd?.()
    staleError?.()
    expect(session.isSpeaking).toBe(true)
    expect(calls.speaking).toHaveBeenLastCalledWith(true)
    expect(utterances[1]!.onend).not.toBeNull()

    utterances[1]!.onend?.()
    expect(session.isSpeaking).toBe(false)
    expect(synth.cancel).toHaveBeenCalledTimes(1)
  })

  it('rejects a repeated identical reply while shared channel is busy and runs the second final dictation turn', () => {
    const { host, recognitions, synth } = makeHost({
      available: async () => 'available',
      voices: [{ name: 'local', lang: 'zh-CN', localService: true }]
    })
    const { calls, handlers } = makeEvents()
    const session = new VoiceSession(host, handlers)

    synth.speaking = true
    expect(session.speakReply('同一答复', 'zh-CN')).toBe('busy')
    expect(synth.cancel).not.toHaveBeenCalled()
    expect(synth.speak).not.toHaveBeenCalled()
    synth.speaking = false

    expect(session.startDictation('zh-CN')).toBe('started')
    recognitions[0]!.emitResult(final('对'))
    expect(session.startDictation('zh-CN')).toBe('started')
    expect(recognitions[0]!.abort).toHaveBeenCalled()
    recognitions[1]!.emitResult(final('对'))
    expect(calls.final.mock.calls.map(call => call[0])).toEqual(['对', '对'])
  })
})
