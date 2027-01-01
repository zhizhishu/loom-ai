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
 * - Reply playback defaults to manual (click). After explicit consent the user
 *   may opt in to auto-continue reading newly arriving answers; this is never
 *   enabled by default, never reads the current answer on opt-in, and never
 *   interrupts dictation. Optionally the user may instead opt in to be invited
 *   when a new public reply arrives: only later replies show accept/decline,
 *   nothing is spoken until manual acceptance (through the same consent gate),
 *   and invite mode is mutually exclusive with auto-continue. Both use only
 *   voices explicitly marked `localService === true`, and barge-in stops only
 *   this component's playback.
 * - After this component finishes reading the current public reply normally, it
 *   offers a one-click local voice reply entry. Nothing listens until the user
 *   clicks it; it reuses the same session and consent/local gates, feeds only
 *   the editable draft, and is cleared by errors, stops, reply changes, hang-up,
 *   disable, unmount or scope changes. An explicit button can barge in while
 *   this component is reading so the user can continue speaking.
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

type PendingVoiceAction = 'dictate' | 'play' | 'auto' | 'invite' | null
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
  const [autoRead, setAutoRead] = useState(false)
  const [inviteRead, setInviteRead] = useState(false)
  const [invitation, setInvitation] = useState<string | null>(null)
  const [relayEntry, setRelayEntryState] = useState<{ reply: string } | null>(null)
  const [pendingAction, setPendingAction] = useState<PendingVoiceAction>(null)
  const [error, setError] = useState<VoiceErrorKind | null>(null)
  const sessionRef = useRef<VoiceSession | null>(null)
  const relayIdentityRef = useRef<{ reply: string } | null>(null)
  const setRelayReply = (reply: string | null) => {
    const entry = reply === null ? null : { reply }
    relayIdentityRef.current = entry
    setRelayEntryState(entry)
  }
  const dictationRef = useRef(dictation)
  dictationRef.current = dictation
  const readVoiceRef = useRef(readVoice)
  readVoiceRef.current = readVoice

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
          setAutoRead(false)
          setInviteRead(false)
          setInvitation(null)
          setRelayReply(null)
          setPendingAction(null)
        }
      },
      onSpeakingChange: speakingNow => {
        setSpeaking(speakingNow)
        if (speakingNow) setRelayReply(null)
      },
      onSpeakEnd: spoken => {
        const session = sessionRef.current
        if (!session || session.isDictating) return
        if (disabledRef.current || spoken !== replyRef.current) return
        if (dictationRef.current !== 'ready' || readVoiceRef.current !== 'ready') return
        setRelayReply(spoken)
      },
      onSpeakError: () => {
        setSpeaking(false)
        setError('speak')
        setRelayReply(null)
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
    setInvitation(null)
    setRelayReply(null)
    setError(null)
    const host = hostRef.current
    const caps = detectVoiceCapabilities(host)
    setDictation(caps.dictation)
    const nextReadVoice: ReadVoiceState = !caps.readAloud ? 'unsupported' : hasLocalVoice(host, languageTag) ? 'ready' : 'no-local'
    setReadVoice(nextReadVoice)
    if (nextReadVoice !== 'ready') {
      setAutoRead(false)
      setInviteRead(false)
    }
    const onVoicesChanged = () => {
      const ready = hasLocalVoice(host, languageTag)
      setReadVoice(current => {
        if (!caps.readAloud) return 'unsupported'
        if (current === 'blocked') return current
        return ready ? 'ready' : 'no-local'
      })
      if (!ready) {
        const session = sessionRef.current
        if (session?.isSpeaking) {
          session.stopSpeaking()
          setSpeaking(false)
        }
        setAutoRead(false)
        setInviteRead(false)
        setInvitation(null)
        setRelayReply(null)
        setPendingAction(current => current === 'dictate' ? current : null)
      }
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
    if (!disabled) return
    const session = sessionRef.current
    session?.stopDictation()
    session?.stopSpeaking()
    setListening(false)
    setSpeaking(false)
    setPendingAction(null)
    setInvitation(null)
    setRelayReply(null)
  }, [disabled])

  const beginDictation = () => {
    if (disabledRef.current) return
    const session = sessionRef.current
    if (!session) return
    setError(null)
    setPendingAction(null)
    setInvitation(null)
    setRelayReply(null)
    const result = session.startDictation(languageTag)
    if (result === 'started') {
      setListening(session.isDictating)
      setSpeaking(session.isSpeaking)
    } else if (result === 'unconfirmed') {
      setDictation('unconfirmed')
      setError('local')
      setConsentGranted(false)
      setAutoRead(false)
      setInviteRead(false)
      setInvitation(null)
    } else if (result === 'unsupported') {
      setDictation('unsupported')
    } else if (result === 'error') {
      setError('failed')
    }
  }

  const playReply = (text: string, stopDictation: boolean) => {
    if (disabledRef.current) return
    const session = sessionRef.current
    if (!session || !text) return
    if (stopDictation) {
      if (session.isDictating) {
        session.stopDictation()
        setListening(false)
      }
    } else if (session.isDictating) {
      return
    }
    setError(null)
    setPendingAction(null)
    setInvitation(null)
    setRelayReply(null)
    const result = session.speakReply(text, languageTag)
    if (result === 'started') {
      setSpeaking(session.isSpeaking)
    } else if (result === 'no-local-voice') {
      setReadVoice('no-local')
      setAutoRead(false)
      setInviteRead(false)
      setInvitation(null)
    } else if (result === 'voice-rejected') {
      setReadVoice('blocked')
      setAutoRead(false)
      setInviteRead(false)
      setInvitation(null)
    } else if (result === 'unsupported') {
      setReadVoice('unsupported')
      setAutoRead(false)
      setInviteRead(false)
      setInvitation(null)
    } else if (result === 'busy') {
      setError('busy')
    } else if (result === 'error') {
      setError('speak')
    }
  }

  const beginPlayback = () => {
    playReply(replyRef.current, true)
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
      setInvitation(null)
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
      setRelayReply(null)
      setError(null)
      return
    }
    if (!consentGranted) {
      setError(null)
      setInvitation(null)
      setPendingAction('play')
      return
    }
    beginPlayback()
  }

  const toggleAutoRead = () => {
    if (disabled || readVoice !== 'ready') return
    const session = sessionRef.current
    if (!session) return
    if (autoRead) {
      setAutoRead(false)
      if (session.isSpeaking) {
        session.stopSpeaking()
        setSpeaking(false)
      }
      setError(null)
      return
    }
    if (!consentGranted) {
      setError(null)
      setInvitation(null)
      setPendingAction('auto')
      return
    }
    setError(null)
    setPendingAction(null)
    setInvitation(null)
    setRelayReply(null)
    setInviteRead(false)
    setAutoRead(true)
  }

  const toggleInviteRead = () => {
    if (disabled || readVoice !== 'ready') return
    const session = sessionRef.current
    if (!session) return
    if (inviteRead) {
      setInviteRead(false)
      setInvitation(null)
      setError(null)
      return
    }
    if (!consentGranted) {
      setError(null)
      setInvitation(null)
      setPendingAction('invite')
      return
    }
    setError(null)
    setPendingAction(null)
    setInvitation(null)
    setRelayReply(null)
    setInviteRead(true)
    if (autoRead) {
      setAutoRead(false)
      if (session.isSpeaking) {
        session.stopSpeaking()
        setSpeaking(false)
      }
    }
  }

  const canInvite = inviteRead && consentGranted && !autoRead && !disabled && readVoice === 'ready' && trimmedReply.length > 0
  const acceptInvitation = () => {
    if (!canInvite || !invitation || invitation !== replyRef.current || sessionRef.current?.isSpeaking) return
    playReply(invitation, true)
  }

  const declineInvitation = () => {
    setInvitation(null)
    setError(null)
  }

  const relayIdentity = relayEntry
  const canRelay = relayIdentity !== null
    && relayIdentityRef.current === relayIdentity
    && relayIdentity.reply === trimmedReply
    && trimmedReply.length > 0
    && !disabled
    && !speaking
    && !listening
    && readVoice === 'ready'
    && dictation === 'ready'
  const startRelayReply = () => {
    if (disabledRef.current || !canRelay) return
    if (!relayIdentity || relayIdentityRef.current !== relayIdentity) return
    if (relayIdentity.reply !== replyRef.current) return
    const session = sessionRef.current
    if (!session || session.isDictating || session.isSpeaking) return
    toggleDictation()
  }

  const allowConsent = () => {
    if (disabledRef.current || !pendingAction) return
    const action = pendingAction
    setPendingAction(null)
    // A voice can disappear while the consent prompt is open, even before voiceschanged.
    if (action !== 'dictate' && !hasLocalVoice(hostRef.current, languageTag)) {
      setReadVoice('no-local')
      return
    }
    setConsentGranted(true)
    if (action === 'dictate') beginDictation()
    else if (action === 'play') beginPlayback()
    else if (action === 'auto') {
      setError(null)
      setInvitation(null)
      setRelayReply(null)
      setInviteRead(false)
      setAutoRead(true)
    } else if (action === 'invite') {
      setError(null)
      setInvitation(null)
      setRelayReply(null)
      setAutoRead(false)
      setInviteRead(true)
    }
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
    setAutoRead(false)
    setInviteRead(false)
    setInvitation(null)
    setRelayReply(null)
    setError(null)
  }

  useEffect(() => {
    const session = sessionRef.current
    setPendingAction(current => (current === 'play' ? null : current))
    setRelayReply(null)
    if (!session) return
    const canAutoRead = autoRead
      && consentGranted
      && !disabled
      && readVoice === 'ready'
      && trimmedReply.length > 0
      && !session.isDictating
    if (canAutoRead) {
      setInvitation(null)
      playReply(trimmedReply, false)
      return
    }
    if (session.isSpeaking) {
      session.stopSpeaking()
      setSpeaking(false)
    }
    if (canInvite) {
      setError(null)
      setInvitation(trimmedReply)
    } else {
      setInvitation(null)
    }
  }, [trimmedReply])

  const hasDictationControl = dictation !== 'unsupported'
  const hasPlayControl = readVoice === 'ready' && trimmedReply.length > 0
  const hasAutoReadControl = readVoice === 'ready'
  const canHangUp = listening || speaking || autoRead || inviteRead || invitation !== null || relayEntry !== null
  const hasReadHint = trimmedReply.length > 0 && (readVoice === 'no-local' || readVoice === 'blocked')
  if (!hasDictationControl && !hasPlayControl && !hasAutoReadControl && !hasReadHint) return null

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
    else if (canRelay) status = t('本轮答复已读完，可点击一键语音回复。')
    else if (autoRead && consentGranted && readVoice === 'ready') status = t('已开启自动续读：新回答到达时用本机声音朗读。')
    else if (inviteRead && !invitation && readVoice === 'ready') status = t('已开启答复邀请：新答复到达时可选择接听或拒绝。')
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
      {canInvite && invitation === trimmedReply && <>
        <strong><Icon name="audio" size={16}/>{t('邀请你听新答复')}</strong>
        <p className="ln-composer-hint" role="status" aria-live="polite">{t('新答复已到达，邀请你接听本机朗读。')}</p>
        <div role="group" aria-label={uiAttribute('答复到达邀请')}>
          <button type="button" disabled={disabled} aria-label={uiAttribute('接听并朗读新答复')} onClick={acceptInvitation}>
            <Icon name="audio" size={15}/>{t('接听')}
          </button>
          <button type="button" disabled={disabled} aria-label={uiAttribute('拒绝本次邀请')} onClick={declineInvitation}>
            <Icon name="stop" size={14}/>{t('拒绝')}
          </button>
        </div>
      </>}
      {(hasDictationControl || hasPlayControl || hasAutoReadControl) && <div role="group" aria-label={uiAttribute('前台语音控制')}>
        {hasDictationControl && !canRelay && <button
          type="button"
          disabled={disabled || dictation !== 'ready'}
          aria-pressed={listening}
          aria-label={listening ? uiAttribute('停止听写') : speaking ? uiAttribute('打断朗读并开始听写') : uiAttribute('开始听写')}
          onClick={toggleDictation}
        >
          <Icon name="audio" size={15}/>{listening ? t('停止听写') : speaking ? t('打断朗读并开始听写') : t('开始听写')}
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
        {canRelay && <button
          type="button"
          disabled={disabled}
          aria-label={uiAttribute('一键语音回复')}
          onClick={startRelayReply}
        >
          <Icon name="audio" size={15}/>{t('一键语音回复')}
        </button>}
        {hasAutoReadControl && <button
          type="button"
          disabled={disabled}
          aria-pressed={autoRead}
          aria-label={autoRead ? uiAttribute('停止自动续读') : uiAttribute('自动续读回答')}
          onClick={toggleAutoRead}
        >
          <Icon name={autoRead ? 'stop' : 'audio'} size={15}/>{autoRead ? t('停止自动续读') : t('自动续读回答')}
        </button>}
        {hasAutoReadControl && <button
          type="button"
          disabled={disabled}
          aria-pressed={inviteRead}
          aria-label={inviteRead ? uiAttribute('停止邀请我听') : uiAttribute('邀请我听答复')}
          onClick={toggleInviteRead}
        >
          <Icon name={inviteRead ? 'stop' : 'audio'} size={15}/>{inviteRead ? t('停止邀请我听') : t('邀请我听答复')}
        </button>}
        {canHangUp && <button
          type="button"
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
