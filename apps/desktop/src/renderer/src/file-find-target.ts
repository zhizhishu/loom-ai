export function isFileFindTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('.file-preview-pane,.file-preview-tabs,.file-preview-find-trigger,.changed-file-popover'))
}
