/**
 * Foreground browser voice session: local-only dictation and manual reply playback.
 *
 * Adapted from RokBot (snapshot 018a2183):
 * - ios/Sources/RokBotCore/VoiceCallEngine.swift: barge-in stops only assistant
 *   playback, generation tokens fence stale audio callbacks, and stop clears state.
 * - packages/web-ui/src/components/chat/VoiceCallOverlay.tsx: cancel/detach old
 *   utterances before scheduling the next one and ignore late callbacks.
 *
 * Copyright (c) 2026 rokbot contributors
 *
 * MIT License
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import {
  classifyRecognitionError,
  getSpeechRecognitionConstructor,
  getSpeechSynthesis,
  getSpeechSynthesisUtteranceConstructor,
  localVoicesFor,
  pickLocalVoice,
  recognitionLanguageTag,
  recognitionResultTranscript,
  resolveVoiceHost,
  type SpeechRecognitionEventLike,
  type SpeechRecognitionLike,
  type SpeechSynthesisLike,
  type SpeechSynthesisUtteranceLike,
  type VoiceHost
} from './voice-draft'

export type DictationStartResult = 'started' | 'unconfirmed' | 'unsupported' | 'error' | 'disposed'
export type SpeakResult = 'started' | 'unsupported' | 'no-local-voice' | 'voice-rejected' | 'busy' | 'error' | 'disposed'

export interface VoiceSessionEvents {
  onDictationStart?(): void
  /** Fires once per newly finalized segment; never interim text or repeats. */
  onDictationFinal?(text: string): void
  onDictationEnd?(): void
  onDictationError?(kind: 'permission' | 'failed'): void
  onSpeakingChange?(speaking: boolean): void
  /** Fires only when the current utterance ends normally; never on stop, error, replacement or dispose. */
  onSpeakEnd?(text: string): void
  onSpeakError?(): void
}

function sharedChannelBusy(synth: SpeechSynthesisLike): boolean {
  return synth.speaking === true || synth.pending === true
}

export class VoiceSession {
  private readonly host: VoiceHost
  private events: VoiceSessionEvents
  private recognition: SpeechRecognitionLike | null = null
  private recognitionToken = 0
  private emittedFinal = new Set<number>()
  private utterance: SpeechSynthesisUtteranceLike | null = null
  private speechToken = 0
  private speaking = false
  private disposed = false

  constructor(host?: unknown, events: VoiceSessionEvents = {}) {
    this.host = resolveVoiceHost(host)
    this.events = events
  }

  get isDictating(): boolean {
    return this.recognition !== null
  }

  get isSpeaking(): boolean {
    return this.speaking
  }

  /**
   * Start on-device dictation. Fails closed if the instance does not retain
   * `processLocally === true`; never starts a cloud fallback.
   */
  startDictation(language?: string): DictationStartResult {
    if (this.disposed) return 'disposed'
    this.stopDictationInternal()
    this.stopSpeaking()

    const Ctor = getSpeechRecognitionConstructor(this.host)
    if (!Ctor) return 'unsupported'
    let recognition: SpeechRecognitionLike
    try {
      recognition = new Ctor()
    } catch {
      return 'error'
    }
    try {
      if (!('processLocally' in recognition)) {
        this.releaseDetachedRecognition(recognition)
        return 'unconfirmed'
      }
      recognition.processLocally = true
      if (recognition.processLocally !== true) {
        this.releaseDetachedRecognition(recognition)
        return 'unconfirmed'
      }
    } catch {
      this.releaseDetachedRecognition(recognition)
      return 'unconfirmed'
    }

    const lang = recognitionLanguageTag(language)
    try {
      recognition.lang = lang
      recognition.continuous = true
      recognition.interimResults = true
      recognition.maxAlternatives = 1
    } catch {
      this.releaseDetachedRecognition(recognition)
      return 'error'
    }

    const token = ++this.recognitionToken
    this.recognition = recognition
    this.emittedFinal = new Set()

    recognition.onstart = () => {
      if (!this.isCurrentRecognition(recognition, token)) return
      this.events.onDictationStart?.()
    }
    recognition.onresult = (event: SpeechRecognitionEventLike) => {
      if (!this.isCurrentRecognition(recognition, token)) return
      // Barge-in stops our own reply playback only; background work is untouched.
      if (this.speaking) this.stopSpeaking()
      this.handleRecognitionResults(event)
    }
    recognition.onerror = event => {
      if (!this.isCurrentRecognition(recognition, token)) return
      const kind = classifyRecognitionError(event?.error)
      this.cleanupRecognition(recognition, true)
      if (kind === 'ignored' || kind === 'no-speech') {
        this.events.onDictationEnd?.()
        return
      }
      this.events.onDictationError?.(kind === 'permission' ? 'permission' : 'failed')
      this.events.onDictationEnd?.()
    }
    recognition.onend = () => {
      if (!this.isCurrentRecognition(recognition, token)) return
      this.cleanupRecognition(recognition, false)
      this.events.onDictationEnd?.()
    }

    try {
      recognition.start()
    } catch {
      this.cleanupRecognition(recognition, true)
      return 'error'
    }
    return 'started'
  }

  stopDictation(): void {
    this.stopDictationInternal()
  }

  /**
   * Manually speak this turn's public reply. Never called automatically.
   * Requires an explicitly local voice, refuses to preempt another shared
   * channel owner, and never calls `cancel()` unless clearing our own utterance.
   */
  speakReply(text: string, language?: string): SpeakResult {
    if (this.disposed) return 'disposed'
    const clean = text.trim()
    if (!clean) {
      this.stopSpeaking()
      return 'error'
    }
    const synth = getSpeechSynthesis(this.host)
    const Utterance = getSpeechSynthesisUtteranceConstructor(this.host)
    if (!synth || !Utterance) return 'unsupported'

    const lang = recognitionLanguageTag(language)
    const voice = pickLocalVoice(localVoicesFor(this.host), lang)
    if (!voice) {
      this.stopSpeaking()
      return 'no-local-voice'
    }

    const hadOwnPlayback = Boolean(this.utterance) || this.speaking
    if (!hadOwnPlayback && sharedChannelBusy(synth)) return 'busy'
    if (hadOwnPlayback) this.stopSpeaking()

    let utterance: SpeechSynthesisUtteranceLike
    try {
      utterance = new Utterance(clean)
    } catch {
      return 'error'
    }
    try {
      utterance.lang = lang
    } catch {
      // Keep the browser default language if the field is read-only.
    }
    try {
      utterance.voice = voice
      if (!utterance.voice || utterance.voice.localService !== true) return 'voice-rejected'
    } catch {
      return 'voice-rejected'
    }

    const token = ++this.speechToken
    this.utterance = utterance
    this.speaking = true
    utterance.onend = () => {
      if (!this.isCurrentUtterance(utterance, token)) return
      const spoken = utterance.text
      this.cleanupUtterance(utterance, false)
      this.events.onSpeakingChange?.(false)
      this.events.onSpeakEnd?.(spoken)
    }
    utterance.onerror = () => {
      if (!this.isCurrentUtterance(utterance, token)) return
      this.cleanupUtterance(utterance, false)
      this.events.onSpeakingChange?.(false)
      this.events.onSpeakError?.()
    }

    try {
      synth.speak(utterance)
    } catch {
      this.cleanupUtterance(utterance, false)
      this.events.onSpeakingChange?.(false)
      return 'error'
    }
    if (this.isCurrentUtterance(utterance, token)) this.events.onSpeakingChange?.(true)
    return 'started'
  }

  stopSpeaking(): void {
    this.stopSpeakingInternal(true)
  }

  /** Stop every browser voice resource and ignore all later callbacks. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stopDictationInternal()
    this.stopSpeakingInternal(false)
    this.events = {}
  }

  private isCurrentRecognition(recognition: SpeechRecognitionLike, token: number): boolean {
    return this.recognition === recognition && this.recognitionToken === token
  }

  private isCurrentUtterance(utterance: SpeechSynthesisUtteranceLike, token: number): boolean {
    return this.utterance === utterance && this.speechToken === token
  }

  private handleRecognitionResults(event: SpeechRecognitionEventLike): void {
    const results = event?.results
    if (!results || typeof results.length !== 'number') return
    const start = typeof event.resultIndex === 'number' && event.resultIndex >= 0 ? event.resultIndex : 0
    for (let index = start; index < results.length; index += 1) {
      const result = results[index]
      if (!result?.isFinal || this.emittedFinal.has(index)) continue
      const text = recognitionResultTranscript(result).trim()
      if (!text) continue
      this.emittedFinal.add(index)
      this.events.onDictationFinal?.(text)
    }
  }

  private stopDictationInternal(): void {
    const recognition = this.recognition
    if (!recognition) return
    this.cleanupRecognition(recognition, true)
  }

  private cleanupRecognition(recognition: SpeechRecognitionLike, abort: boolean): void {
    if (this.recognition === recognition) {
      this.recognition = null
      this.recognitionToken += 1
    }
    recognition.onstart = null
    recognition.onresult = null
    recognition.onerror = null
    recognition.onend = null
    this.emittedFinal = new Set()
    if (abort) this.releaseDetachedRecognition(recognition)
  }

  private releaseDetachedRecognition(recognition: SpeechRecognitionLike): void {
    try {
      if (typeof recognition.abort === 'function') recognition.abort()
    } catch {
      // Ignore browser cleanup errors.
    }
    try {
      if (typeof recognition.stop === 'function') recognition.stop()
    } catch {
      // Ignore browser cleanup errors.
    }
  }

  private stopSpeakingInternal(notify: boolean): void {
    const utterance = this.utterance
    const wasSpeaking = this.speaking
    if (!utterance && !wasSpeaking) return
    this.speaking = false
    if (utterance) {
      this.cleanupUtterance(utterance, true)
    } else {
      this.speechToken += 1
    }
    if (notify && wasSpeaking) this.events.onSpeakingChange?.(false)
  }

  private cleanupUtterance(utterance: SpeechSynthesisUtteranceLike, cancel: boolean): void {
    const owned = this.utterance === utterance
    if (owned) {
      this.utterance = null
      this.speaking = false
      this.speechToken += 1
    }
    utterance.onend = null
    utterance.onerror = null
    if (cancel && owned) {
      const synth = getSpeechSynthesis(this.host)
      try {
        if (synth && typeof synth.cancel === 'function') synth.cancel()
      } catch {
        // Ignore browser cleanup errors.
      }
    }
  }
}
