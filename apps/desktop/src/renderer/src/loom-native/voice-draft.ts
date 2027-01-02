/**
 * Browser voice helpers for the foreground VoiceDraft.
 *
 * Adapted concepts from RokBot's VoiceCallEngine.swift (client-side silence/barge-in
 * state handling) and VoiceCallOverlay.tsx (generation-fenced playback cleanup),
 * Copyright (c) 2026 rokbot contributors, MIT License, snapshot 018a2183.
 * The full MIT notice is kept in voice-session.ts.
 *
 * Privacy boundary for this module:
 * - Dictation is only considered usable when the browser can prove on-device
 *   recognition (`SpeechRecognition.available({ processLocally: true })` === 'available').
 * - If that cannot be determined, dictation stays disabled; we never fall back to
 *   cloud speech recognition.
 * - Playback only uses voices explicitly marked `localService === true`; there is
 *   no default/remote voice fallback.
 */

export type DictationCapability = 'checking' | 'ready' | 'unconfirmed' | 'unsupported'
export type VoiceErrorKind = 'permission' | 'local' | 'failed' | 'speak' | 'busy'

export interface SpeechRecognitionAlternativeLike {
  transcript?: string
}

export interface SpeechRecognitionResultLike {
  isFinal?: boolean
  length?: number
  [index: number]: SpeechRecognitionAlternativeLike | undefined
}

export interface SpeechRecognitionEventLike {
  resultIndex?: number
  results?: ArrayLike<SpeechRecognitionResultLike>
}

export interface SpeechRecognitionErrorEventLike {
  error?: string
}

export interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  processLocally?: boolean
  onstart: ((event?: unknown) => void) | null
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null
  onend: ((event?: unknown) => void) | null
  start(): void
  stop(): void
  abort(): void
}

export interface SpeechRecognitionConstructorLike {
  new (): SpeechRecognitionLike
  available?: (options: { langs: string[]; processLocally: boolean }) => Promise<string> | string
}

export interface SpeechSynthesisVoiceLike {
  name?: string
  lang?: string
  localService?: boolean
  default?: boolean
  voiceURI?: string
}

export interface SpeechSynthesisUtteranceLike {
  text: string
  lang: string
  voice: SpeechSynthesisVoiceLike | null
  onend: ((event?: unknown) => void) | null
  onerror: ((event?: unknown) => void) | null
}

export interface SpeechSynthesisUtteranceConstructorLike {
  new (text?: string): SpeechSynthesisUtteranceLike
}

export interface SpeechSynthesisLike {
  speak(utterance: SpeechSynthesisUtteranceLike): void
  cancel?(): void
  getVoices?(): SpeechSynthesisVoiceLike[]
  speaking?: boolean
  pending?: boolean
  addEventListener?(type: string, listener: () => void): void
  removeEventListener?(type: string, listener: () => void): void
}

export type VoiceHost = Record<string, unknown>

/** Resolve the browser capability host; tests can pass an explicit fake host. */
export function resolveVoiceHost(scope?: unknown): VoiceHost {
  if (scope && typeof scope === 'object') return scope as VoiceHost
  if (typeof window !== 'undefined') return window as unknown as VoiceHost
  if (typeof globalThis !== 'undefined') return globalThis as VoiceHost
  return {}
}

export function isElectronVoiceHost(host: VoiceHost): boolean {
  const nav = host.navigator
  if (!nav || typeof nav !== 'object') return false
  const ua = (nav as { userAgent?: unknown }).userAgent
  return typeof ua === 'string' && /\bElectron\//i.test(ua)
}

export function getSpeechRecognitionConstructor(scope?: unknown): SpeechRecognitionConstructorLike | null {
  const host = resolveVoiceHost(scope)
  // Electron does not initialize Chrome's SodaInstaller singleton; probing
  // SpeechRecognition.available({ processLocally: true }) aborts/hangs the Electron target.
  if (isElectronVoiceHost(host)) return null
  for (const key of ['SpeechRecognition', 'webkitSpeechRecognition'] as const) {
    const ctor = host[key]
    if (typeof ctor === 'function') return ctor as unknown as SpeechRecognitionConstructorLike
  }
  return null
}

export function getSpeechSynthesis(scope?: unknown): SpeechSynthesisLike | null {
  const host = resolveVoiceHost(scope)
  const synth = host.speechSynthesis
  if (!synth || typeof synth !== 'object') return null
  const candidate = synth as unknown as SpeechSynthesisLike
  return typeof candidate.speak === 'function' ? candidate : null
}

export function getSpeechSynthesisUtteranceConstructor(scope?: unknown): SpeechSynthesisUtteranceConstructorLike | null {
  const host = resolveVoiceHost(scope)
  const ctor = host.SpeechSynthesisUtterance
  return typeof ctor === 'function' ? ctor as unknown as SpeechSynthesisUtteranceConstructorLike : null
}

/**
 * Synchronous capability snapshot. A recognition constructor without the static
 * `available` probe cannot establish local processing, so it is `unconfirmed`.
 */
export function detectVoiceCapabilities(scope?: unknown): { dictation: DictationCapability; readAloud: boolean } {
  const recognition = getSpeechRecognitionConstructor(scope)
  const dictation: DictationCapability = !recognition
    ? 'unsupported'
    : typeof recognition.available === 'function'
      ? 'checking'
      : 'unconfirmed'
  const readAloud = Boolean(getSpeechSynthesis(scope) && getSpeechSynthesisUtteranceConstructor(scope))
  return { dictation, readAloud }
}

/**
 * Only `available` with `processLocally: true` enables dictation. Downloadable,
 * downloading, unavailable, rejected or missing probes all stay disabled.
 */
export async function checkLocalDictation(scope: unknown, language: string): Promise<Exclude<DictationCapability, 'checking'>> {
  const Ctor = getSpeechRecognitionConstructor(scope)
  if (!Ctor) return 'unsupported'
  const available = Ctor.available
  if (typeof available !== 'function') return 'unconfirmed'
  const lang = recognitionLanguageTag(language)
  try {
    const result = await available({ langs: [lang], processLocally: true })
    return result === 'available' ? 'ready' : 'unconfirmed'
  } catch {
    return 'unconfirmed'
  }
}

export function recognitionLanguageTag(language?: string): string {
  const raw = (language ?? '').trim()
  if (!raw) return 'zh-CN'
  if (raw === 'en') return 'en-US'
  if (raw === 'zh' || raw === 'zh-CN') return 'zh-CN'
  return raw.includes('-') ? raw : 'zh-CN'
}

function normalizedLang(language?: string): string {
  return (language ?? '').trim().toLowerCase().replace(/_/g, '-')
}

function languageMatches(voice: SpeechSynthesisVoiceLike, target: string): boolean {
  const voiceLang = normalizedLang(voice.lang)
  if (!voiceLang) return false
  if (voiceLang === target) return true
  const voiceBase = voiceLang.split('-')[0]
  const targetBase = target.split('-')[0]
  return Boolean(voiceBase && targetBase && voiceBase === targetBase)
}

/**
 * Pick only a voice explicitly marked `localService === true`, preferring the
 * active interface language. Never fall back to an unknown/default or remote
 * voice: callers must disable read-aloud and say why when this returns undefined.
 */
export function pickLocalVoice(voices: readonly SpeechSynthesisVoiceLike[] | undefined, language?: string): SpeechSynthesisVoiceLike | undefined {
  const list = Array.isArray(voices) ? voices.filter((voice): voice is SpeechSynthesisVoiceLike => Boolean(voice) && typeof voice === 'object') : []
  const local = list.filter(voice => voice.localService === true)
  if (local.length === 0) return undefined
  const target = normalizedLang(language)
  return local.find(voice => normalizedLang(voice.lang) === target)
    ?? local.find(voice => languageMatches(voice, target))
    ?? local[0]
}

/** Local voices currently reported by the browser (never remote/unknown ones). */
export function localVoicesFor(scope?: unknown): SpeechSynthesisVoiceLike[] {
  const synth = getSpeechSynthesis(scope)
  if (!synth) return []
  try {
    const voices = synth.getVoices?.()
    return Array.isArray(voices)
      ? voices.filter((voice): voice is SpeechSynthesisVoiceLike => Boolean(voice) && typeof voice === 'object' && voice.localService === true)
      : []
  } catch {
    return []
  }
}

export function hasLocalVoice(scope: unknown, language?: string): boolean {
  return Boolean(pickLocalVoice(localVoicesFor(scope), language))
}

export function recognitionResultTranscript(result: SpeechRecognitionResultLike | undefined): string {
  if (!result) return ''
  const first = result[0]
  const transcript = first?.transcript ?? (result as unknown as { transcript?: string }).transcript
  return typeof transcript === 'string' ? transcript : ''
}

export function classifyRecognitionError(code: string | undefined): 'permission' | 'ignored' | 'no-speech' | 'failed' {
  if (code === 'aborted') return 'ignored'
  if (code === 'no-speech') return 'no-speech'
  if (code === 'not-allowed' || code === 'service-not-allowed') return 'permission'
  return 'failed'
}
