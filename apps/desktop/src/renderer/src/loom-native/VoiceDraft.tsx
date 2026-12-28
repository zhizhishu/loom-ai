import { useEffect, useRef, useState } from 'react'
import { uiAttribute, useInterfaceLanguage, useUiText } from '../interface-language'
import { Icon } from './icons'
import {
  checkLocalDictation,
  detectVoiceCapabilities,
  getSpeechSynthesis,
  hasLocalVoice,
  recognitionLanguageTag,
  resolveVoiceHost,
  type DictationCapability,
  type VoiceErrorKind,
  type VoiceHost
} from './voice-draft'
import { VoiceSession } from './voice-session'

/**
 * Foreground voice controls for an editable draft.
 *
 * - Dictation is local-only: it stays disabled unless the browser proves
 *   `processLocally` availability. There is no cloud recognition fallback.
 * - Reply playback is manual only (click), uses only voices explicitly marked
 *   `localService === true`, and barge-in stops only this component's playback.
 *   If no local voice exists or the system rejects the voice assignment, read
 *   aloud is disabled with an honest hint instead of falling back to cloud TTS.
 * - `speechSynthesis` is a shared channel: we never cancel it unless clearing
 *   our own active utterance, and we refuse to start while another player owns it.
 * - Explicit consent is required before the first voice action. Hang-up, denied
 *   permission, reply changes, repeated clicks, stale callbacks and unmount all
 *   stop browser voice resources; no audio is stored, no screen is captured and
 *   `onText` only delivers each newly finalized segment (never sends).
 *
 * Voice session cleanup patterns adapted from RokBot (MIT, snapshot 018a2183);
 * see voice-session.ts for the full notice.
 */
export interface VoiceDraftProps {
  /** Receives only each newly finalized dictation segment; the foreground author inserts it into the editable draft and never auto-sends. */
  onText: (value: string) => void
  /** This turn's public reply; playback starts only when the user clicks. */
  reply?: string
  disabled?: boolean
}

type PendingVoiceAction = 'dictate' | 'play' | null
type ReadVoiceState = 'ready' | 'no-local' | 'blocked' | 'unsupported'

export function VoiceDraft({ onText, reply, disabled = false }: VoiceDraftProps): React.JSX.Element | null {
  const t = useUiText()
  const language = useInterfaceLanguage()
  const languageTag = recognitionLanguageTag(language)
  const trimmedReply = (reply ?? '').trim()

  const onTextRef = useRef(onText)
  onTextRef.current = onText
  const replyRef = useRef(trimmedReply)
  replyRef.current = trimmedReply
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const hostRef = useRef<VoiceHost | null>(null)
  const host = hostRef.current ?? (hostRef.current = resolveVoiceHost())
  const capabilitiesRef = useRef<{ dictation: DictationCapability; readAloud: boolean } | null>(null)
  const initialCapabilities = capabilitiesRef.current ?? (capabilitiesRef.current = detectVoiceCapabilities(host))
  const initialReadVoice = (): ReadVoiceState => {
    if (!initialCapabilities.readAloud) return 'unsupported'
    return hasLocalVoice(host, languageTag) ? 'ready' : 'no-local'
  }

  const [dictation, setDictation] = useState<DictationCapability>(initialCapabilities.dictation)
  const [readVoice, setReadVoice] = useState<ReadVoiceState>(initialReadVoice)
  const [listening, setListening] = useState(false)
  const [speaking, setSpeaking] = useState(false)
  const [consentGranted, setConsentGranted] = useState(false)
  const [pendingAction, setPendingAction] = useState<PendingVoiceAction>(null)
  const [error, setError] = useState<VoiceErrorKind | null>(null)
  const sessionRef = useRef<VoiceSession | null>(null)

  useEffect(() => {
    const session = new VoiceSession(hostRef.current, {
      onDictationStart: () => {
        setListening(true)
        setError(null)
      },
      onDictationFinal: text => {
        onTextRef.current(text)
      },
      onDictationEnd: () => {
        setListening(false)
      },
      onDictationError: kind => {
        setListening(false)
        setError(kind)
        if (kind === 'permission') {
          setConsentGranted(false)
          setPendingAction(null)
        }
      },
      onSpeakingChange: speakingNow => {
        setSpeaking(speakingNow)
      },
      onSpeakError: () => {
        setSpeaking(false)
        setError('speak')
      }
    })
    sessionRef.current = session
    return () => {
      session.dispose()
      if (sessionRef.current === session) sessionRef.current = null
    }
  }, [])

  useEffect(() => {
    const session = sessionRef.current
    session?.stopDictation()
    session?.stopSpeaking()
    setListening(false)
    setSpeaking(false)
    setPendingAction(null)
    setError(null)
    const host = hostRef.current
    const caps = detectVoiceCapabilities(host)
    setDictation(caps.dictation)
    setReadVoice(!caps.readAloud ? 'unsupported' : hasLocalVoice(host, languageTag) ? 'ready' : 'no-local')
    const onVoicesChanged = () => {
      setReadVoice(current => {
        if (!caps.readAloud) return 'unsupported'
        if (current === 'blocked') return current
        return hasLocalVoice(host, languageTag) ? 'ready' : 'no-local'
      })
    }
    const synth = getSpeechSynthesis(host)
    if (caps.readAloud && synth && typeof synth.addEventListener === 'function') {
      synth.addEventListener('voiceschanged', onVoicesChanged)
    }
    let cancelled = false
    if (caps.dictation === 'checking') {
      void checkLocalDictation(host, languageTag).then(result => {
        if (!cancelled) setDictation(result)
      })
    }
    return () => {
      cancelled = true
      if (caps.readAloud && synth && typeof synth.removeEventListener === 'function') {
        synth.removeEventListener('voiceschanged', onVoicesChanged)
      }
    }
  }, [languageTag])

  useEffect(() => {
    const session = sessionRef.current
    if (session?.isSpeaking) {
      session.stopSpeaking()
      setSpeaking(false)
    }
    setPendingAction(current => (current === 'play' ? null : current))
  }, [reply])

  useEffect(() => {
    if (!disabled) return
    const session = sessionRef.current
    session?.stopDictation()
    session?.stopSpeaking()
    setListening(false)
    setSpeaking(false)
    setPendingAction(null)
  }, [disabled])

  const beginDictation = () => {
    if (disabledRef.current) return
    const session = sessionRef.current
    if (!session) return
    setError(null)
    setPendingAction(null)
    const result = session.startDictation(languageTag)
    if (result === 'started') {
      setListening(session.isDictating)
      setSpeaking(session.isSpeaking)
    } else if (result === 'unconfirmed') {
      setDictation('unconfirmed')
      setError('local')
      setConsentGranted(false)
    } else if (result === 'unsupported') {
      setDictation('unsupported')
    } else if (result === 'error') {
      setError('failed')
    }
  }

  const beginPlayback = () => {
    if (disabledRef.current) return
    const session = sessionRef.current
    if (!session) return
    const text = replyRef.current
    if (!text) return
    setError(null)
    setPendingAction(null)
    if (session.isDictating) {
      session.stopDictation()
      setListening(false)
    }
    const result = session.speakReply(text, languageTag)
    if (result === 'started') {
      setSpeaking(session.isSpeaking)
    } else if (result === 'no-local-voice') {
      setReadVoice('no-local')
    } else if (result === 'voice-rejected') {
      setReadVoice('blocked')
    } else if (result === 'unsupported') {
      setReadVoice('unsupported')
    } else if (result === 'busy') {
      setError('busy')
    } else if (result === 'error') {
      setError('speak')
    }
  }

  const toggleDictation = () => {
    if (disabled) return
    const session = sessionRef.current
    if (!session) return
    if (session.isDictating) {
      session.stopDictation()
      setListening(false)
      setError(null)
      return
    }
    if (dictation !== 'ready') {
      if (dictation === 'unconfirmed') setError('local')
      return
    }
    if (!consentGranted) {
      setError(null)
      setPendingAction('dictate')
      return
    }
    beginDictation()
  }

  const togglePlayback = () => {
    if (disabled || readVoice !== 'ready' || !trimmedReply) return
    const session = sessionRef.current
    if (!session) return
    if (session.isSpeaking) {
      session.stopSpeaking()
      setSpeaking(false)
      setError(null)
      return
    }
    if (!consentGranted) {
      setError(null)
      setPendingAction('play')
      return
    }
    beginPlayback()
  }

  const allowConsent = () => {
    if (disabled) return
    const action = pendingAction
    setConsentGranted(true)
    setPendingAction(null)
    if (action === 'dictate') beginDictation()
    else if (action === 'play') beginPlayback()
  }

  const cancelConsent = () => {
    setPendingAction(null)
  }

  const hangUp = () => {
    const session = sessionRef.current
    session?.stopDictation()
    session?.stopSpeaking()
    setListening(false)
    setSpeaking(false)
    setPendingAction(null)
    setError(null)
  }

  const hasDictationControl = dictation !== 'unsupported'
  const hasPlayControl = readVoice === 'ready' && trimmedReply.length > 0
  const hasReadHint = trimmedReply.length > 0 && (readVoice === 'no-local' || readVoice === 'blocked')
  if (!hasDictationControl && !hasPlayControl && !hasReadHint) return null

  const askingConsent = !consentGranted && pendingAction !== null
  const errorText = error === 'permission'
    ? t('麦克风权限被拒绝，已停止语音。')
    : error === 'local'
      ? t('无法确认本机听写，已禁用听写。')
      : error === 'speak'
        ? t('朗读失败，已停止。')
        : error === 'busy'
          ? t('朗读通道正忙，未抢占其他播放。')
          : error === 'failed'
            ? t('语音暂时不可用，已停止。')
            : null
  let status: string | null = null
  if (!errorText && !askingConsent) {
    if (listening) status = t('正在听写，文本会进入可编辑草稿。')
    else if (speaking) status = t('正在朗读本轮公开答复。')
    else if (readVoice === 'blocked') status = t('无法使用本机朗读声音，已禁用朗读。')
    else if (readVoice === 'no-local' && trimmedReply) status = t('没有可用的本机朗读声音，已禁用朗读。')
    else if (dictation === 'checking') status = t('正在确认本机听写能力…')
    else if (dictation === 'unconfirmed') status = t('无法确认本机听写，已禁用听写。')
  }

  return <section className="ln-approval-request" aria-label={uiAttribute('前台语音')} data-voice-draft aria-busy={dictation === 'checking' || askingConsent}>
    {askingConsent ? <>
      <strong><Icon name="audio" size={16}/>{t('使用语音前请确认')}</strong>
      <p>{t('听写只在本机识别可用时开启，朗读只使用本机声音，不把录音发到系统云服务。')}</p>
      <p>{t('不保存录音、不截屏、不自动发送；文本只进入可编辑草稿。')}</p>
      <div role="group" aria-label={uiAttribute('语音授权')}>
        <button type="button" disabled={disabled} onClick={allowConsent}>{t('允许使用语音')}</button>
        <button type="button" disabled={disabled} onClick={cancelConsent}>{t('取消')}</button>
      </div>
    </> : <>
      {errorText && <p role="alert" className="ln-inline-error">{errorText}</p>}
      {(hasDictationControl || hasPlayControl) && <div role="group" aria-label={uiAttribute('前台语音控制')}>
        {hasDictationControl && <button
          type="button"
          disabled={disabled || dictation !== 'ready'}
          aria-pressed={listening}
          aria-label={listening ? uiAttribute('停止听写') : uiAttribute('开始听写')}
          onClick={toggleDictation}
        >
          <Icon name="audio" size={15}/>{listening ? t('停止听写') : t('开始听写')}
        </button>}
        {hasPlayControl && <button
          type="button"
          disabled={disabled}
          aria-pressed={speaking}
          aria-label={speaking ? uiAttribute('停止朗读') : uiAttribute('朗读本轮公开答复')}
          onClick={togglePlayback}
        >
          <Icon name={speaking ? 'stop' : 'audio'} size={15}/>{speaking ? t('停止朗读') : t('朗读答复')}
        </button>}
        {(listening || speaking) && <button
          type="button"
          disabled={disabled}
          aria-label={uiAttribute('挂断并清理本次语音')}
          onClick={hangUp}
        >
          <Icon name="stop" size={14}/>{t('挂断')}
        </button>}
      </div>}
      {status && <p className="ln-composer-hint" role="status" aria-live="polite">{status}</p>}
    </>}
  </section>
}
