import type { LocalAttachmentSourceView, MissionAttachmentDraft, ThreadMessageAttachmentView } from '@contracts'
import { NavigationIcon } from './NavigationIcon'

export type MissionDraftAttachment =
  | { kind: 'stored'; attachment: LocalAttachmentSourceView }
  | { kind: 'local'; id: string; file: File; kindHint: 'file' | 'directory' }

export function missionAttachmentDrafts(attachments: MissionDraftAttachment[]): MissionAttachmentDraft[] {
  return attachments
    .filter((attachment): attachment is Extract<MissionDraftAttachment, {kind: 'local'}> => attachment.kind === 'local')
    .map(({ id, file, kindHint }) => ({ id, file, kindHint }))
}

export function missionLocalAttachmentView(
  attachment: Extract<MissionDraftAttachment, {kind: 'local'}>
): ThreadMessageAttachmentView {
  const directory = attachment.kindHint === 'directory'
  return {
    id: attachment.id,
    displayName: attachment.file.name,
    kind: attachment.kindHint,
    fileCount: directory ? null : 1,
    mediaType: directory ? 'inode/directory' : attachment.file.type || null,
    byteSize: directory ? null : attachment.file.size,
    previewKind: !directory && attachment.file.type.startsWith('image/') ? 'image' : !directory && attachment.file.type.startsWith('video/') ? 'video' : 'none',
    availability: 'unknown'
  }
}

export function TeamGlyph(): React.JSX.Element { return <NavigationIcon name="users"/> }
