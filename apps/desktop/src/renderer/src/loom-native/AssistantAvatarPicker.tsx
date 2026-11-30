import { useEffect, useRef, useState } from 'react'
import type { ThreadClient } from '../camp-client'
import { OpenBotAvatar } from '../OpenBotAvatar'
import { openBotAvatarShape } from '../open-bot-avatar-catalog'
import {
  ASSISTANT_AVATAR_COLORS,
  ASSISTANT_AVATAR_SHAPES,
  assistantAvatarChoice,
  saveAssistantBotAvatar,
  saveAssistantUploadedAvatar,
  assistantAvatarErrorKey
} from './assistant-avatar'
import { UiText, getInterfaceLanguage, uiAttribute } from '../interface-language'

const han = /[\u3400-\u9fff]/u
function avatarErrorText(cause: unknown, fallback: string): string {
  const key = assistantAvatarErrorKey(cause)
  if (key) return uiAttribute(key)
  if (cause instanceof Error) {
    const message = uiAttribute(cause.message)
    if (getInterfaceLanguage() !== 'en' || !han.test(message)) return message
  }
  return fallback
}

/**
 * Avatar choice for one assistant: a live preview of the upstream shape library
 * plus a picture upload through the existing Core member avatar IPC. Applying a
 * shape saves an ordinary managed member avatar, so nothing here implies a person,
 * a role or a built-in preset, and a saved username/role is never rewritten.
 */
export function AssistantAvatarPicker({ client, value, disabled, onBusyChange, onChange }: {
  client: Pick<ThreadClient, 'memberAvatars'>
  value: string | null
  disabled: boolean
  onBusyChange?(busy: boolean): void
  onChange(value: string | null): void
}) {
  const saved = assistantAvatarChoice(value)
  const fallback = ASSISTANT_AVATAR_SHAPES[0] ?? null
  const [shapeId, setShapeId] = useState(saved?.shapeId ?? fallback?.id ?? '')
  const [color, setColor] = useState(saved?.color ?? fallback?.defaultColor ?? '#f97316')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const attempt = useRef(0)
  const shape = openBotAvatarShape(shapeId) ?? fallback

  useEffect(() => () => { attempt.current++ }, [])
  useEffect(() => {
    if (!saved) return
    setShapeId(saved.shapeId)
    setColor(saved.color)
  }, [saved?.shapeId, saved?.color])
  useEffect(() => {
    onBusyChange?.(busy)
    return () => onBusyChange?.(false)
  }, [busy, onBusyChange])

  const apply = async (): Promise<void> => {
    if (!shape || busy || disabled) return
    const current = ++attempt.current
    setBusy(true)
    setError('')
    try {
      const ref = await saveAssistantBotAvatar(client, shape.id, color)
      if (attempt.current === current) onChange(ref)
    } catch (cause) {
      if (attempt.current === current) {
        setError(avatarErrorText(cause, uiAttribute('头像暂时无法保存。')))
      }
    } finally {
      if (attempt.current === current) setBusy(false)
    }
  }

  const upload = async (): Promise<void> => {
    if (busy || disabled) return
    const current = ++attempt.current
    setBusy(true)
    setError('')
    try {
      const selection = await client.memberAvatars.selectSource()
      if (!selection) return
      const ref = await saveAssistantUploadedAvatar(client, selection)
      if (attempt.current === current) onChange(ref)
    } catch (cause) {
      if (attempt.current === current) {
        setError(avatarErrorText(cause, uiAttribute('图片暂时无法保存。')))
      }
    } finally {
      if (attempt.current === current) setBusy(false)
    }
  }

  if (!shape) return <p className="ln-native-help" role="status">{<UiText zh={"暂时没有可用的头像外形。"} />}</p>
  return <div className="ln-assistant-avatar" aria-label={uiAttribute("助手头像")}>
    <div className="ln-assistant-avatar-preview" aria-hidden="true">
      <OpenBotAvatar definition={shape.definition} color={color} label="" followPointer className="ln-assistant-avatar-stage"/>
    </div>
    <div className="ln-assistant-avatar-body">
      <div className="ln-assistant-avatar-shapes" role="group" aria-label={uiAttribute("头像外形")}>
        {ASSISTANT_AVATAR_SHAPES.map(item => <button key={item.id} type="button" className="ln-assistant-avatar-shape"
          aria-pressed={item.id === shape.id} aria-label={item.name} title={item.name} disabled={disabled || busy}
          onClick={() => setShapeId(item.id)}>
          <OpenBotAvatar definition={item.definition} color={color} label="" followPointer={false}/>
        </button>)}
      </div>
      <div className="ln-assistant-avatar-colors" role="group" aria-label={uiAttribute("头像颜色")}>
        {ASSISTANT_AVATAR_COLORS.map(item => <button key={item} type="button" className="ln-assistant-avatar-color"
          aria-pressed={item === color} aria-label={item} title={item}
          style={{ '--ln-assistant-avatar-color': item } as React.CSSProperties}
          disabled={disabled || busy} onClick={() => setColor(item)}/>)}
      </div>
      <div className="ln-assistant-avatar-actions">
        <button type="button" className="ln-action" disabled={disabled || busy} onClick={() => { void apply() }}>
          {busy ? uiAttribute('正在保存…') : uiAttribute('使用这个外形')}
        </button>
        <button type="button" className="ln-action" disabled={disabled || busy} onClick={() => { void upload() }}>
          {<UiText zh={"上传图片"} />}
        </button>
        {value && <button type="button" className="ln-text-action" disabled={disabled || busy}
          onClick={() => onChange(null)}>{<UiText zh={"恢复自动头像"} />}</button>}
      </div>
      <small className="ln-assistant-avatar-help">
        {<UiText zh={"PNG、JPG 或动图 GIF，最大 10 MB。不选外形时，这个助手会按它的 ID 自动佩戴一个会动的头像。"} />}
      </small>
      {error && <p className="ln-native-help" role="alert">{error}</p>}
    </div>
  </div>
}
