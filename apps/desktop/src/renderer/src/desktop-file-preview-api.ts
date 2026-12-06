import type { FilePreviewApi } from '@contracts'

/** Native file operations stay lazy; explicit browser adapters never enter this path. */
export const desktopFilePreviewApi: FilePreviewApi = {
  updateRetention: input => window.loom.filePreview.updateRetention?.(input) ?? Promise.resolve(),
  onResourcesReleased: listener => window.loom.filePreview.onResourcesReleased?.(listener) ?? (() => undefined),
  bindThread: id => window.loom.filePreview.bindThread(id),
  open: input => window.loom.filePreview.open(input),
  restore: input => window.loom.filePreview.restore(input),
  reopen: input => window.loom.filePreview.reopen(input),
  readText: input => window.loom.filePreview.readText(input),
  readPage: input => window.loom.filePreview.readPage(input),
  resolveLine: input => window.loom.filePreview.resolveLine(input),
  readBinary: input => window.loom.filePreview.readBinary(input),
  prepareHtmlSite: input => window.loom.filePreview.prepareHtmlSite(input),
  releaseHtmlSite: input => window.loom.filePreview.releaseHtmlSite(input),
  prepareHtml: input => window.loom.filePreview.prepareHtml(input),
  reload: input => window.loom.filePreview.reload(input),
  release: input => window.loom.filePreview.release(input),
  openInSystem: input => window.loom.filePreview.openInSystem(input),
  revealInFolder: input => window.loom.filePreview.revealInFolder(input),
  copyPath: input => window.loom.filePreview.copyPath(input),
  chooseAuthorizedRoot: input => window.loom.filePreview.chooseAuthorizedRoot(input),
  onExternalUpdate: listener => window.loom.filePreview.onExternalUpdate(listener)
}
