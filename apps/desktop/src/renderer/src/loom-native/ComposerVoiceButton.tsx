import { useLayoutEffect, useRef, useState } from 'react'
import { useInterfaceLanguage } from '../interface-language'
import { checkLocalDictation, detectVoiceCapabilities, recognitionLanguageTag, resolveVoiceHost } from './voice-draft'
import { VoiceSession } from './voice-session'

/** The composer keys this button by conversation. No session or late result can follow a thread switch. */
export function ComposerVoiceButton({ draft, onDraft, onNotice }: {
  draft: string
  onDraft(value: string): void
  onNotice(message: string): void
}) {
  const language = useInterfaceLanguage()
  const en = language === 'en'
  const tag = recognitionLanguageTag(language)
  const [readyFor, setReadyFor] = useState<string | null>(null)
  const [listening, setListening] = useState(false)
  const session = useRef<VoiceSession | null>(null)
  const current = useRef({ draft, onDraft, onNotice })
  useLayoutEffect(() => { current.current = { draft, onDraft, onNotice } }, [draft, onDraft, onNotice])

  useLayoutEffect(() => {
    const host = resolveVoiceHost()
    if (detectVoiceCapabilities(host).dictation !== 'checking') return
    let cancelled = false
    const voice = new VoiceSession(host, {
      onDictationFinal(text) {
        // A single result event can finalize several segments before React commits the next draft.
        const editor = current.current
        const space = /[a-z0-9]$/i.test(editor.draft) && /^[a-z0-9]/i.test(text) ? ' ' : ''
        editor.draft += space + text
        editor.onDraft(editor.draft)
      },
      onDictationEnd: () => setListening(false),
      onDictationError(kind) {
        current.current.onNotice(kind === 'permission'
          ? en ? 'Allow microphone access to dictate.' : '请允许麦克风访问后再听写。'
          : en ? 'Dictation failed. Please try again.' : '听写失败，请重试。')
      }
    })
    session.current = voice
    setListening(false)
    setReadyFor(null)
    void checkLocalDictation(host, tag).then(result => {
      if (!cancelled && result === 'ready') setReadyFor(tag)
    })
    const stopWhenHidden = () => {
      if (!document.hidden || !voice.isDictating) return
      voice.stopDictation()
      setListening(false)
    }
    document.addEventListener('visibilitychange', stopWhenHidden)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', stopWhenHidden)
      voice.dispose()
      session.current = null
    }
  }, [tag, en])

  if (readyFor !== tag) return null
  const label = listening ? (en ? 'Stop dictation' : '停止听写') : (en ? 'Start on-device dictation' : '开始本地听写')
  const toggle = () => {
    const voice = session.current
    if (!voice) return
    if (voice.isDictating) voice.stopDictation()
    else if (voice.startDictation(tag) !== 'started') onNotice(en ? 'On-device dictation is unavailable.' : '当前无法启动本地听写。')
    setListening(voice.isDictating)
  }
  return <button type="button" className="ln-composer-voice" data-testid="composer-voice-button"
    aria-label={label} title={label} aria-pressed={listening} onClick={toggle}>
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" aria-hidden="true" focusable="false">
      <rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4m-3 0h6"/>
    </svg>
  </button>
}
