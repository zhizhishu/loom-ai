import { useEffect, useRef, useState } from 'react'
import type { ThreadClient } from '../camp-client'
import { OpenBotAvatar } from '../OpenBotAvatar'
import { LoomMark } from './Avatar'
import { AvatarCropDialog } from '../AvatarCropDialog'
import { normalizeMemberAvatarSource, type NormalizedMemberAvatarSource } from '../member-avatar-image'
import { avatarDisplayStyle } from '../member-avatar-crop'
import { useManagedAvatarUrl } from '../use-managed-avatar'
import { openBotAvatarShape } from '../open-bot-avatar-catalog'
import {
  ASSISTANT_AVATAR_COLORS,
  ASSISTANT_AVATAR_SHAPES,
  assistantAvatarChoice,
  saveAssistantBotAvatar,
  saveAssistantUploadedAvatar,
  assistantAvatarErrorKey
} from './assistant-avatar'
import { UiText, getInterfaceLanguage, uiAttribute, useInterfaceLanguage } from '../interface-language'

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
  const en = useInterfaceLanguage() === 'en'
  const saved = assistantAvatarChoice(value)
  const fallback = ASSISTANT_AVATAR_SHAPES[0] ?? null
  const initialShapeId = saved?.shapeId ?? fallback?.id ?? ''
  const initialColor = saved?.color ?? fallback?.defaultColor ?? ASSISTANT_AVATAR_COLORS[0]
  const [shapeId, setShapeId] = useState(initialShapeId)
  const [color, setColor] = useState(initialColor)
  const [busy, setBusy] = useState(false)
  const [cropSource, setCropSource] = useState<NormalizedMemberAvatarSource | null>(null)
  const [previewShape, setPreviewShape] = useState(false)
  const picture = value && !saved && !previewShape ? value : null
  const { url, image, loading } = useManagedAvatarUrl(picture, 'icon', client?.memberAvatars?.read ?? null)
  const [error, setError] = useState('')
  const attempt = useRef(0)
  // Older saved shapes can still be previewed and reapplied outside the grid.
  const shape = openBotAvatarShape(shapeId) ?? fallback

  useEffect(() => () => { attempt.current++ }, [])
  useEffect(() => {
    setPreviewShape(false)
    setShapeId(initialShapeId)
    setColor(initialColor)
  }, [value, initialShapeId, initialColor])
  useEffect(() => {
    onBusyChange?.(busy || Boolean(cropSource))
    return () => onBusyChange?.(false)
  }, [busy, cropSource, onBusyChange])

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
      const normalized = await normalizeMemberAvatarSource(selection)
      if (attempt.current === current) setCropSource(normalized)
    } catch (cause) {
      if (attempt.current === current) {
        setError(avatarErrorText(cause, uiAttribute('暂时无法读取图片。')))
      }
    } finally {
      if (attempt.current === current) setBusy(false)
    }
  }

  if (!shape) return <p className="ln-native-help" role="status">{<UiText zh={"暂时没有可用的头像外形。"} />}</p>
  return <div className="ln-assistant-avatar" aria-label={uiAttribute("助手头像")}>
    <div className="ln-assistant-avatar-preview" aria-hidden="true">
      {picture
        ? url
          ? <img className="ln-avatar-picture" src={url} alt="" draggable={false}
              style={image?.displayCrop ? avatarDisplayStyle(image.displayCrop, image.width, image.height) : undefined} />
          : loading ? <span className="ln-spinner" /> : <small>{uiAttribute('无法加载')}</small>
        : <OpenBotAvatar definition={shape.definition} color={color} label="" followPointer className="ln-assistant-avatar-stage"/>}
    </div>
    <div className="ln-assistant-avatar-body">
      <button type="button" className="ln-assistant-avatar-auto" disabled={disabled || busy}
        onClick={() => onChange(null)}>
        <LoomMark/>{uiAttribute(en
          ? 'Automatic avatar (sakura-pink Little Q for the primary Pi assistant, colorful spirits for other assistants)'
          : '自动头像（Pi 主助手用樱花粉小 Q，其他助手自动匹配小精灵）')}
      </button>
      <div className="ln-assistant-avatar-shapes" role="group" aria-label={uiAttribute("头像外形")}>
        {ASSISTANT_AVATAR_SHAPES.map(item => <button key={item.id} type="button" className="ln-assistant-avatar-shape"
          aria-pressed={!picture && item.id === shape.id} aria-label={item.name} title={item.name} disabled={disabled || busy}
          onClick={() => { setShapeId(item.id); setPreviewShape(true) }}>
          <OpenBotAvatar definition={item.definition} color={color} label="" still/>
        </button>)}
      </div>
      <div className="ln-assistant-avatar-colors" role="group" aria-label={uiAttribute("头像颜色")}>
        {ASSISTANT_AVATAR_COLORS.map(item => <button key={item} type="button" className="ln-assistant-avatar-color"
          aria-pressed={!picture && item === color} aria-label={item} title={item}
          style={{ '--ln-assistant-avatar-color': item } as React.CSSProperties}
          disabled={disabled || busy} onClick={() => { setColor(item); setPreviewShape(true) }}/>)}
      </div>
      <div className="ln-assistant-avatar-actions">
        <button type="button" className="ln-action" disabled={disabled || busy || Boolean(picture)} onClick={() => { void apply() }}>
          {busy ? uiAttribute('正在保存…') : uiAttribute('使用这个外形')}
        </button>
        <button type="button" className="ln-action" disabled={disabled || busy} onClick={() => { void upload() }}>
          {<UiText zh={"上传图片"} />}
        </button>
        {value && <button type="button" className="ln-text-action" disabled={disabled || busy}
          onClick={() => onChange(null)}>{<UiText zh={"恢复自动头像"} />}</button>}
      </div>
      <small className="ln-assistant-avatar-help">
        {<UiText zh={"PNG、JPG 或动图 GIF，最大 10 MB。"} />}
      </small>
      {error && <p className="ln-native-help" role="alert">{error}</p>}
    </div>
    {cropSource && <AvatarCropDialog source={cropSource} onClose={() => setCropSource(null)}
      onConfirm={async (source, crop) => {
        const current = ++attempt.current
        const ref = await saveAssistantUploadedAvatar(client, source, crop)
        if (attempt.current === current) {
          setPreviewShape(false)
          onChange(ref)
        }
      }} />}
  </div>
}
