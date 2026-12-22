import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useInterfaceLanguage } from '../interface-language'
import { ARTIFACT_HTML_FRAME_SANDBOX, artifactHtmlFrameDocument } from './artifact-service'
import './presentation-viewer.css'

/** Fullscreen belongs to the surrounding reader, never the untrusted frame. */
export function useViewerFullscreen() {
  const host = useRef<HTMLDivElement>(null)
  const returnTo = useRef<HTMLElement | null>(null)
  const generation = useRef(0)
  const [full, setFull] = useState(false)
  const close = useCallback(() => {
    generation.current++
    const node = host.current
    if (node?.hasAttribute('popover')) {
      try { node.hidePopover?.() } catch { /* already closed */ }
      node.removeAttribute('popover')
    }
    if (node && document.fullscreenElement === node) void document.exitFullscreen().catch(() => {})
    setFull(false)
    returnTo.current?.focus({ preventScroll: true })
  }, [])
  const open = useCallback(() => {
    const node = host.current
    if (!node) return
    returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setFull(true)
    node.focus({ preventScroll: true })
    const token = ++generation.current
    const fallback = () => {
      if (token !== generation.current || host.current !== node || !node.isConnected) return
      // Lift the same DOM subtree above clipped chat bubbles without reloading an iframe.
      if (typeof node.showPopover === 'function') {
        try { node.setAttribute('popover', 'manual'); node.showPopover() }
        catch { node.removeAttribute('popover') }
      }
      node.focus({ preventScroll: true })
    }
    try { if (node.requestFullscreen) void node.requestFullscreen().catch(fallback); else fallback() }
    catch { fallback() }
  }, [])
  useEffect(() => {
    if (!full) return
    const node = host.current
    const changed = () => { if (document.fullscreenElement !== node) close() }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    document.addEventListener('fullscreenchange', changed)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('fullscreenchange', changed)
      document.removeEventListener('keydown', escape, true)
    }
  }, [full, close])
  return { host, full, open, close }
}

export type HtmlSandboxViewerProps = {
  text: string
  fileName: string
  compact?: boolean
  allowFullscreen?: boolean
  hideModeSwitch?: boolean
  frameTestId?: string
  onRequestExpand?: () => void
}

export function HtmlSandboxViewer({ text, fileName, compact = false, allowFullscreen = true, hideModeSwitch = false, frameTestId, onRequestExpand }: HtmlSandboxViewerProps): React.JSX.Element {
  const [source, setSource] = useState(false)
  const screen = useViewerFullscreen()
  const en = useInterfaceLanguage() === 'en'
  const doc = useMemo(() => artifactHtmlFrameDocument(text), [text])
  return <div className="ln-reader ln-html-reader" ref={screen.host} tabIndex={-1} data-full={screen.full} data-compact={compact && !screen.full} aria-label={fileName}>
    <div className="ln-reader-toolbar" role="group" aria-label={en ? 'HTML view' : '网页视图'}>
      {!hideModeSwitch && <><button type="button" onClick={() => setSource(false)} aria-pressed={!source}>{en ? 'Web preview' : '网页预览'}</button>
      <button type="button" onClick={() => setSource(true)} aria-pressed={source}>{en ? 'Source' : '源码查看'}</button></>}
      {allowFullscreen && <button type="button" className="ln-reader-end" onClick={screen.full ? screen.close : onRequestExpand ?? screen.open}>
        {screen.full ? (en ? 'Exit fullscreen' : '退出全屏') : (en ? 'Fullscreen' : '全屏')}
      </button>}
    </div>
    {source && !hideModeSwitch
      ? <pre className="ln-html-source" tabIndex={0}><code>{text}</code></pre>
      : <iframe data-testid={frameTestId} className="ln-html-surface" title={fileName + (en ? ' · Web preview' : ' · 网页预览')}
          srcDoc={doc} sandbox={ARTIFACT_HTML_FRAME_SANDBOX} referrerPolicy="no-referrer"/>}
  </div>
}
