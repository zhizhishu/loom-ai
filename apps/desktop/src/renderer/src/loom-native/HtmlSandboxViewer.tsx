import { useMemo, useState } from 'react'
import { useViewerFullscreen } from './viewer-fullscreen'
import { useInterfaceLanguage } from '../interface-language'
import { ARTIFACT_HTML_FRAME_SANDBOX, artifactHtmlFrameDocument } from './artifact-service'
import './presentation-viewer.css'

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
    {(!hideModeSwitch || allowFullscreen) && <div className="ln-reader-toolbar" role="group" aria-label={en ? 'HTML view' : '网页视图'}>
      {!hideModeSwitch && <><button type="button" onClick={() => setSource(false)} aria-pressed={!source}>{en ? 'Web preview' : '网页预览'}</button>
      <button type="button" onClick={() => setSource(true)} aria-pressed={source}>{en ? 'Source' : '源码查看'}</button></>}
      {allowFullscreen && <button type="button" className="ln-reader-end" onClick={screen.full ? screen.close : onRequestExpand ?? (() => screen.open())}>
        {screen.full ? (en ? 'Exit fullscreen' : '退出全屏') : (en ? 'Fullscreen' : '全屏')}
      </button>}
    </div>}
    {source && !hideModeSwitch
      ? <pre className="ln-html-source" tabIndex={0}><code>{text}</code></pre>
      : <iframe data-testid={frameTestId} className="ln-html-surface" title={fileName + (en ? ' · Web preview' : ' · 网页预览')}
          srcDoc={doc} sandbox={ARTIFACT_HTML_FRAME_SANDBOX} referrerPolicy="no-referrer"/>}
  </div>
}
