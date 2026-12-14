import { useLayoutEffect, useState } from 'react'
import type { MemberAvatarCrop } from '@contracts'
import { MemberAvatarCropper } from './MemberAvatarCropper'
import { FormMessage, SurfaceDialog } from './loom-native/Controls'
import { clampAvatarCrop, defaultAvatarCrop, rotateAvatarCropQuarterTurns } from './member-avatar-crop'
import { normalizedMemberAvatarBlob, rotateNormalizedAvatarSource, type NormalizedMemberAvatarSource } from './member-avatar-image'
import { readErrorMessage } from './error-message'
import { uiAttribute } from './interface-language'
import './diagnostics-avatar.css'

export function AvatarCropDialog({ source, onClose, onConfirm }: {
  source: NormalizedMemberAvatarSource
  onClose(): void
  onConfirm(image: NormalizedMemberAvatarSource, crop: MemberAvatarCrop): Promise<void>
}) {
  const [image, setImage] = useState(source)
  const [turns, setTurns] = useState(0)
  // Read the last edited crop in its original orientation, so four turns restore it exactly.
  const [framing, setFraming] = useState(() => ({ crop: defaultAvatarCrop(source.width, source.height), turns: 0 }))
  const crop = clampAvatarCrop(rotateAvatarCropQuarterTurns(framing.crop, turns - framing.turns), image.width, image.height)
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const theme = typeof document === 'undefined' ? 'day'
    : document.querySelector('.ln-app')?.getAttribute('data-theme') ?? document.documentElement.dataset.theme

  useLayoutEffect(() => {
    const preview = URL.createObjectURL(normalizedMemberAvatarBlob(image))
    setUrl(preview)
    return () => URL.revokeObjectURL(preview)
  }, [image])

  const rotate = async (delta: number) => {
    if (busy || source.kind === 'gif') return
    setBusy(true)
    setError('')
    try {
      const next = (turns + delta + 4) % 4
      const rotated = await rotateNormalizedAvatarSource(source, next)
      setImage(rotated)
      setTurns(next)
    } catch (cause) {
      setError(readErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const reset = () => {
    setTurns(0)
    setImage(source)
    setFraming({ crop: defaultAvatarCrop(source.width, source.height), turns: 0 })
    setError('')
  }

  const confirm = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onConfirm(image, crop)
      onClose()
    } catch (cause) {
      setError(readErrorMessage(cause))
      setBusy(false)
    }
  }

  return <SurfaceDialog open className="ln-avatar-cut" theme={theme === 'night' ? 'night' : 'day'}
    title={uiAttribute('调整头像')} closeLabel={uiAttribute('关闭头像裁剪')} onClose={() => { if (!busy) onClose() }}>
    <div className="ln-avatar-cut-body">
      {url && <MemberAvatarCropper sourceUrl={url} sourceWidth={image.width} sourceHeight={image.height}
        value={crop} onChange={next => setFraming({ crop: next, turns })} disabled={busy} canRotate={image.kind !== 'gif'}
        onRotateLeft={() => void rotate(-1)} onRotateRight={() => void rotate(1)} onReset={reset} />}
      {error && <FormMessage error>{error}</FormMessage>}
    </div>
    <footer className="ln-avatar-cut-actions">
      <button className="ln-action" type="button" disabled={busy} onClick={onClose}>{uiAttribute('取消')}</button>
      <button className="ln-action is-primary" type="button" disabled={busy || !url} onClick={() => void confirm()}>
        {uiAttribute('使用此头像')}
      </button>
    </footer>
  </SurfaceDialog>
}
