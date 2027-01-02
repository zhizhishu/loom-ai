import { describe, expect, it, vi } from 'vitest'
import {
  checkLocalDictation,
  classifyRecognitionError,
  detectVoiceCapabilities,
  getSpeechRecognitionConstructor,
  hasLocalVoice,
  localVoicesFor,
  pickLocalVoice,
  recognitionLanguageTag,
  recognitionResultTranscript,
  type SpeechRecognitionConstructorLike,
  type SpeechRecognitionEventLike,
  type SpeechSynthesisVoiceLike
} from './voice-draft'

function recognitionCtor(available?: (options: { langs: string[]; processLocally: boolean }) => Promise<string> | string): SpeechRecognitionConstructorLike {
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
  }
  if (available) Object.assign(FakeRecognition, { available })
  return FakeRecognition as unknown as SpeechRecognitionConstructorLike
}

describe('local voice capability detection', () => {
  it('reports unsupported when no browser speech API exists', () => {
    expect(detectVoiceCapabilities({})).toEqual({ dictation: 'unsupported', readAloud: false })
  })

  it('keeps dictation unconfirmed without a local availability probe', () => {
    expect(detectVoiceCapabilities({ SpeechRecognition: recognitionCtor() }).dictation).toBe('unconfirmed')
  })

  it('checks the local probe when available exists and supports webkit prefix', () => {
    const ctor = recognitionCtor(async () => 'available')
    expect(detectVoiceCapabilities({ webkitSpeechRecognition: ctor }).dictation).toBe('checking')
    expect(getSpeechRecognitionConstructor({ webkitSpeechRecognition: ctor })).toBe(ctor)
  })

  it('skips SpeechRecognition probes inside Electron hosts where SODA is uninitialized', async () => {
    const available = vi.fn(async () => 'available')
    const electronHost = {
      navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 LOOM/0.1.0 Electron/43.1.1 Safari/537.36' },
      webkitSpeechRecognition: recognitionCtor(available)
    }
    expect(getSpeechRecognitionConstructor(electronHost)).toBeNull()
    expect(detectVoiceCapabilities(electronHost).dictation).toBe('unsupported')
    await expect(checkLocalDictation(electronHost, 'zh-CN')).resolves.toBe('unsupported')
    expect(available).not.toHaveBeenCalled()
  })

  it('requires speechSynthesis and SpeechSynthesisUtterance for read aloud', () => {
    const synth = { speak: vi.fn() }
    expect(detectVoiceCapabilities({ speechSynthesis: synth }).readAloud).toBe(false)
    expect(detectVoiceCapabilities({ speechSynthesis: synth, SpeechSynthesisUtterance: class {} }).readAloud).toBe(true)
  })

  it('enables dictation only when processLocally availability resolves available', async () => {
    const available = vi.fn(async () => 'available')
    const host = { SpeechRecognition: recognitionCtor(available) }
    await expect(checkLocalDictation(host, 'en')).resolves.toBe('ready')
    expect(available).toHaveBeenCalledWith({ langs: ['en-US'], processLocally: true })
  })

  it('disables dictation for downloadable, downloading, unavailable, rejection and missing probes', async () => {
    for (const result of ['downloadable', 'downloading', 'unavailable']) {
      await expect(checkLocalDictation({ SpeechRecognition: recognitionCtor(async () => result) }, 'zh-CN')).resolves.toBe('unconfirmed')
    }
    await expect(checkLocalDictation({ SpeechRecognition: recognitionCtor(async () => { throw new Error('denied') }) }, 'zh-CN')).resolves.toBe('unconfirmed')
    await expect(checkLocalDictation({ SpeechRecognition: recognitionCtor() }, 'zh-CN')).resolves.toBe('unconfirmed')
    await expect(checkLocalDictation({}, 'zh-CN')).resolves.toBe('unsupported')
  })
})

describe('voice and transcript helpers', () => {
  it('maps interface languages to recognition tags', () => {
    expect(recognitionLanguageTag('en')).toBe('en-US')
    expect(recognitionLanguageTag('zh-CN')).toBe('zh-CN')
    expect(recognitionLanguageTag('zh')).toBe('zh-CN')
    expect(recognitionLanguageTag('fr-FR')).toBe('fr-FR')
    expect(recognitionLanguageTag('')).toBe('zh-CN')
  })

  it('picks only explicitly local voices and never falls back to remote or default voices', () => {
    const voices: SpeechSynthesisVoiceLike[] = [
      { name: 'remote-zh', lang: 'zh-CN', localService: false },
      { name: 'unknown-en', lang: 'en-US' },
      { name: 'local-en', lang: 'en-US', localService: true },
      { name: 'local-zh', lang: 'zh-CN', localService: true }
    ]
    expect(pickLocalVoice(voices, 'en-US')?.name).toBe('local-en')
    expect(pickLocalVoice(voices, 'zh-CN')?.name).toBe('local-zh')
    expect(pickLocalVoice([{ name: 'remote-en', lang: 'en-US', localService: false }], 'en-US')).toBeUndefined()
    expect(pickLocalVoice([{ name: 'unknown-en', lang: 'en-US' }], 'en-US')).toBeUndefined()
    expect(pickLocalVoice([], 'en-US')).toBeUndefined()
    expect(pickLocalVoice(undefined, 'en-US')).toBeUndefined()
  })

  it('exposes only local voices and honest local-voice availability', () => {
    const voices: SpeechSynthesisVoiceLike[] = [
      { name: 'remote-zh', lang: 'zh-CN', localService: false },
      { name: 'local-zh', lang: 'zh-CN', localService: true }
    ]
    const host = { speechSynthesis: { speak: vi.fn(), getVoices: vi.fn(() => voices) } }
    expect(localVoicesFor(host).map(voice => voice.name)).toEqual(['local-zh'])
    expect(hasLocalVoice(host, 'zh-CN')).toBe(true)
    expect(hasLocalVoice({ speechSynthesis: { speak: vi.fn(), getVoices: () => [voices[0]] } }, 'zh-CN')).toBe(false)
    expect(hasLocalVoice({}, 'zh-CN')).toBe(false)
  })

  it('reads recognition transcripts from standard and minimal result shapes', () => {
    expect(recognitionResultTranscript({ 0: { transcript: 'hi' }, isFinal: true })).toBe('hi')
    expect(recognitionResultTranscript({ 0: undefined, transcript: 'fallback' } as never)).toBe('fallback')
    expect(recognitionResultTranscript(undefined)).toBe('')
  })

  it('classifies permission and lifecycle errors conservatively', () => {
    expect(classifyRecognitionError('not-allowed')).toBe('permission')
    expect(classifyRecognitionError('service-not-allowed')).toBe('permission')
    expect(classifyRecognitionError('aborted')).toBe('ignored')
    expect(classifyRecognitionError('no-speech')).toBe('no-speech')
    expect(classifyRecognitionError('network')).toBe('failed')
    expect(classifyRecognitionError(undefined)).toBe('failed')
  })
})
