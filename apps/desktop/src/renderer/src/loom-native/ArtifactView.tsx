import './artifact-view.css'
import { HtmlSandboxViewer } from './HtmlSandboxViewer'
import { useViewerFullscreen } from './viewer-fullscreen'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { LoomReviewRecordReceipt } from '@contracts'
import { useThreadClient } from '../camp-client'
import { readErrorMessage } from '../error-message'
import { useOptionalFilePreview } from '../file-preview-access'
import { AgentMarkdown } from './AgentMarkdown'
import { ArtifactAnnotation } from './ArtifactAnnotation'
import { ArtifactPdfPreview } from './ArtifactPdfPreview'
import { ArtifactPptxPreview } from './ArtifactPptxPreview'
import { artifactSourceQuoteMatches, htmlSourceQuote, locateArtifactElementQuote, type ArtifactQuote } from './artifact-quote'
import { readArtifactSourceSelection } from './html-annotation'
import { markdownDiff, remarkDiff } from './artifact-diff'
import { Icon } from './icons'
import { useOpenShareDialog } from './share-dialog'
import { ArtifactXlsxPreview } from './ArtifactXlsxPreview'
import './artifact-ux.css'
import type { ArtifactSelection } from './types'
import {
  acceptanceLabel,
  artifactCandidateFacts,
  artifactDownload,
  artifactFileName,
  artifactPreviewKind,
  artifactReviewLabel,
  artifactReviewRejectionMessage,
  artifactSizeLabel,
  artifactVersionLabel,
  artifactWorkspaceReference,
  newReviewDraft,
  readArtifactPreview,
  reviewDraftComplete,
  stripLeadingHeading,
  stageReviewBlocked,
  releaseStageReviewRework,
  prepareArtifactReviewAttempt,
  sendArtifactReviewAttempt,
  rememberUnconfirmedReviewAttempt,
  recallUnconfirmedReviewAttempt,
  discardUnconfirmedReviewAttempt,
  taskStatusLabel,
  verificationLabel,
  type ArtifactMedia,
  type ArtifactPreviewState,
  type ArtifactReviewDraft,
  type ArtifactReviewAttempt,
  type ArtifactReviewKind
} from './artifact-service'
import { uiAttribute } from '../interface-language'

/**
 * 图片/视频预览的 object URL：切换文件、重试、关闭浮层都必须 revoke，否则 Blob 会一直留在内存里。
 * 只负责地址生命周期，字节仍然只来自 Core 的一次预览回执。
 */
function useArtifactMediaUrl(media: ArtifactMedia | null, expectedKind: 'image' | 'video'): string | null {
  const [pair, setPair] = useState<{ media: ArtifactMedia; url: string } | null>(null)
  useEffect(() => {
    if (media === null || media.kind !== expectedKind) {
      setPair(null)
      return
    }
    const objectUrl = URL.createObjectURL(new Blob([media.bytes as BlobPart], { type: media.mediaType }))
    setPair({ media, url: objectUrl })
    return () => { URL.revokeObjectURL(objectUrl) }
  }, [expectedKind, media])
  return media !== null && pair?.media === media && media.kind === expectedKind ? pair.url : null
}

/**
 * 成果状态位（M7-C）：只描述这份成果现在在哪一步，不接管验收写入口。
 * 审查还在办、或控制事实还没读到，这里就是「审查中」，不会是「等你」。
 * 导出成纯组件，让状态文案能在静态渲染里被验证。
 */
export function ArtifactReviewStatus({ kind }: { kind: ArtifactReviewKind }): React.JSX.Element | null {
  const label = artifactReviewLabel(kind)
  if (label === '') return null
  return <>
    <div className="ln-artifact-fact" data-fact="review-status">
      <span className="ln-artifact-fact-label">{uiAttribute("成果状态")}</span>
      <span className="ln-artifact-badge" data-state={kind}>{label}</span>
    </div>
    {kind === 'reviewing' && <p className="ln-artifact-fact-note">{uiAttribute("助手审查还没有交回结论。")}</p>}
    {kind === 'fixing' && <p className="ln-artifact-fact-note">{uiAttribute("助手正在按审查意见返工。")}</p>}
    {kind === 'ready' && <p className="ln-artifact-fact-note">{uiAttribute("这份归档没有可验收的候选。")}</p>}
  </>
}

/**
 * 受阻说明：任务被阻塞（或 Core 只写了阻塞原因）时，把真实原因和安全的下一步摆出来。
 * 原因键是 task.blockedReason（阶段审查为 `stage review: <reason>`）。
 * 阶段审查受阻多一个已有的写出口「退回重做」（loom.task.release）；其他阻塞只有刷新，
 * 因为 execution_authority_lost 之类不是退回重发能解决的。
 */
export function ArtifactReviewBlockedNotice({ reason, onRefresh, onReleaseRework = null }: {
  reason: string | null
  onRefresh(): void
  /** 只有阶段审查受阻才传真实调用；传 null 就不渲染退回重做按钮。失败提示由调用方负责。 */
  onReleaseRework?: (() => Promise<void>) | null
}): React.JSX.Element {
  const detail = (reason ?? '').trim()
  // pending 只活在这一次点击里：重复点不会写出第二条 loom.task.release。
  const [releasing, setReleasing] = useState(false)
  // 只有阶段审查受阻、且调用方给了真实调用时，才有退回重做。
  const rework = stageReviewBlocked(detail) ? onReleaseRework : null
  return <div className="ln-artifact-state" role="status" data-state="blocked">
    <strong>{uiAttribute("受阻")}</strong>
    <p className="ln-artifact-fact-note">{detail === '' ? uiAttribute("任务已被阻塞，但没有记录阻塞原因。") : detail}</p>
    {rework !== null && <button
      type="button" className="ln-artifact-retry" data-action="release-stage-review"
      disabled={releasing} aria-busy={releasing}
      onClick={() => {
        if (releasing) return
        setReleasing(true)
        // 调用方用现有错误展示位承接失败；这里只结束这次点击的 pending。
        void Promise.resolve(rework()).catch(() => undefined).finally(() => setReleasing(false))
      }}
    >{releasing ? uiAttribute("正在退回…") : uiAttribute("退回重做")}</button>}
    <button type="button" className="ln-artifact-retry" onClick={onRefresh}>{uiAttribute("刷新记录")}</button>
  </div>
}

/**
 * 网页成果（Canvas 单文件页面）的两个阅读态：视觉预览与源码。默认视觉——文本只做两态显示，
 * 不改变归档字节，也不额外渲染第二份正文。
 */
export type ArtifactHtmlView = 'visual' | 'source'

/**
 * 网页预览 / 源码查看的切换。`.html`/`.htm` 才有它；视觉态是默认值，源码态只是同一份文本的
 * 另一个显示形态，不重新取数、不改变验收或归档。
 */
export function ArtifactHtmlViewSwitch({ mode, onChange }: {
  mode: ArtifactHtmlView
  onChange(next: ArtifactHtmlView): void
}): React.JSX.Element {
  return <span className="ln-artifact-html-switch" role="group" aria-label="网页视图" data-testid="artifact-html-switch">
    <button
      type="button" className="ln-artifact-download" data-testid="artifact-html-visual"
      data-active={mode === 'visual' ? 'true' : 'false'} aria-pressed={mode === 'visual'}
      onClick={() => onChange('visual')}
    >网页预览</button>
    <button
      type="button" className="ln-artifact-download" data-testid="artifact-html-source"
      data-active={mode === 'source' ? 'true' : 'false'} aria-pressed={mode === 'source'}
      onClick={() => onChange('source')}
    >源码查看</button>
  </span>
}

/**
 * 网页成果的隔离预览。iframe 的 `sandbox` 只放行脚本，且永远不带 `allow-same-origin`：
 * 文档在不透明来源里跑脚本，读不到应用的存储、cookie 与 DOM，也不能提交表单、弹窗或改顶层。
 * 文档另带一条固定 CSP：脚本与样式只认内联（Canvas 单文件），图片/字体/媒体只认 data: 与 blob:，
 * 连接、表单与 base 改写全关——CDN、远程图片、接口请求与相对路径资源都进不来。
 * srcdoc 里只有「一条 doctype + 一条 CSP meta + 原件文本」，不改原件字节，也不做任何 HTML 解析或重写。
 * 多文件网页请看旁边的「当前工作区网页预览」，不要在这里给口子。
 */
export function ArtifactHtmlFrame({ text, fileName }: { text: string; fileName: string }): React.JSX.Element {
  return <div className="ln-artifact-media" data-html-view="visual">
    <HtmlSandboxViewer text={text} fileName={fileName} hideModeSwitch allowFullscreen={false} frameTestId="artifact-html-frame"/>
    <p className="ln-artifact-image-hint">隔离预览：脚本在沙箱内运行、读不到应用数据；CDN、远程图片与接口请求被策略挡住。多文件网页请用「当前工作区网页预览」。</p>
  </div>
}

/**
 * 「当前工作区网页预览」：把会话工作区里的同名路径交给桌面端内置的文件预览（真 HtmlFileViewer），
 * 不是在弹窗里再开一个渲染器。这是唯一能看多文件网页与超过归档预览上限的回退入口。
 *
 * 事实边界刻意写明：这个入口读的是当前工作区里的同名文件，不是你正在验收的那份不可变归档：
 * 同一路径可能已被改动、已不存在，Mission 若在独立工作目录（worktree）里生成过文件，同名路径
 * 还可能根本不在当前工作区。没有 FilePreview 上下文时（浏览器/嵌入式挂载）不渲染任何按钮，
 * 调用方走原有提示，不造一个点不动的入口。
 *
 * 真的打开成功后必须交还浮层（`onOpened`）：文件预览面站在成果浮层后面，遮罩不关就会被焦点陷阱
 * 卡住，用户点不到任何东西。失败不交还，错误留在原地。
 */
export function ArtifactWorkspacePreviewEntry({ threadId, reference, onOpened = null }: {
  threadId: string
  /** 已过 `artifactWorkspaceReference` 的工作区引用；null 由调用方决定不渲染。 */
  reference: string
  /** 已在预览或系统应用里真的打开之后的回调（成果浮层用它关自己）；error 不调。 */
  onOpened?: (() => void) | null
}): React.JSX.Element | null {
  const preview = useOptionalFilePreview()
  const mounted = useRef(false)
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const [opening, setOpening] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  // 端口/工作区不成立就不画按钮：绝不交一个不存在的入口给用户点。
  if (preview === null || threadId.trim() === '') return null
  const open = async (): Promise<void> => {
    if (opening) return
    setOpening(true)
    setFailure(null)
    let opened = false
    try {
      // 只发既有的 camp_workspace 授权引用；路径授权、根目录校验与打开结果全由文件预览服务决定。
      const outcome = await preview.open({ kind: 'camp_workspace', threadId, rawReference: reference })
      if (outcome.kind === 'error') setFailure(outcome.error.message === '' ? '打不开这个工作区文件。' : outcome.error.message)
      // preview = 已在内置预览里打开；system = 已交给系统应用打开。两者都是真的打开，才交还浮层。
      else if (outcome.kind === 'preview' || outcome.kind === 'system') opened = true
    } catch (error) {
      setFailure(readErrorMessage(error, '打不开这个工作区文件。'))
    }
    // 先收掉这次点击的 pending，再交还浮层：不让回调触发卸载后还在自己身上 setState。
    setOpening(false)
    if (opened && mounted.current) onOpened?.()
  }
  return <div className="ln-artifact-workspace-preview" data-workspace-preview="true">
    <button
      type="button" className="ln-artifact-retry" data-testid="artifact-workspace-preview"
      disabled={opening} aria-busy={opening} onClick={() => { void open() }}
    >{opening ? '正在打开当前工作区网页…' : '当前工作区网页预览'}</button>
    <p className="ln-artifact-fact-note">同名当前文件，不是归档；任务若在独立工作目录生成，此处可能没有该文件。</p>
    {failure !== null && <div className="ln-artifact-error" role="alert">{failure}</div>}
  </div>
}

/**
 * 并排与覆盖共用一个阅读器；仅覆盖路径由 Radix Dialog 提供焦点陷阱与滚动锁。
 * 正文只显示 loom.artifact.preview 真实返回的文本，上下文只显示真实的候选/评审/核验投影。
 * 这里不缓存第二份正文，也不在挂载或刷新时自动写任何验收结论。
 */
// Unsaved review text is scoped to the authenticated client and immutable file /
// candidate identity. Closing a panel is not the same as cancelling its draft.
// This deliberately stays in memory, not browser storage or user files.
type ReviewDraftMemory = { identity: string; draft: ArtifactReviewDraft | null; note: string }
const reviewDrafts = new WeakMap<object, Map<string, ReviewDraftMemory>>()
function savedDrafts(client: object): Map<string, ReviewDraftMemory> {
  let drafts = reviewDrafts.get(client)
  if (!drafts) { drafts = new Map(); reviewDrafts.set(client, drafts) }
  return drafts
}

export function ArtifactView({ selection, dock, onClose, onRefresh, fallbackFocus = null, contextAvailable = true, theme: suppliedTheme, onQuote, focusQuote = null }: {
  selection: ArtifactSelection
  dock?: { expanded: boolean; onExpand(): void; onBack(): void; returnOnEscape: boolean }
  onQuote?(quote: ArtifactQuote): void
  /** 历史选文回看只定位同一份归档、版本和文件。 */
  focusQuote?: ArtifactQuote | null
  fallbackFocus?: HTMLElement | null
  contextAvailable?: boolean
  theme?: 'day' | 'night'
  onClose(): void
  onRefresh(): Promise<void>
}): React.JSX.Element {
  const client = useThreadClient()
  const openShare = useOpenShareDialog()
  const { artifact, bundle } = selection
  const missionId = bundle.mission.missionId
  const fileName = artifactFileName(artifact.relativePath)
  const previewKind = artifactPreviewKind(artifact.relativePath)
  const markdown = previewKind === 'markdown'
  const html = previewKind === 'html'
  // 只有网页成果才谈得上「当前工作区网页预览」；引用不成立时整条入口不渲染。
  const workspaceReference = html ? artifactWorkspaceReference(artifact.relativePath) : null
  // 网页成果默认进隔离预览；用户切换或回看已核实的源码引用才显示原文。
  const [chosenView, setHtmlView] = useState<ArtifactHtmlView>('visual')
  const [openedQuote, setOpenedQuote] = useState<{ key: string; selector?: string } | null>(null)
  const [annotating, setAnnotating] = useState(false)

  // 触发浮层的那个元素：关闭后焦点必须回到它，找不到就交给浏览器默认处理。
  const opener = useRef<HTMLElement | null>(typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null)
  // The app supplies the live theme across this portal; legacy callers use the initial app theme.
  const [initialTheme] = useState(() => typeof document === 'undefined' ? undefined : document.querySelector('.ln-app')?.getAttribute('data-theme') ?? document.documentElement.dataset.theme)
  const theme = suppliedTheme ?? initialTheme

  const facts = useMemo(
    () => artifactCandidateFacts(bundle, artifact, selection.candidate),
    [bundle, artifact, selection.candidate])
  const documentText = useRef<HTMLDivElement>(null)
  const [textSelection, setTextSelection] = useState<string | null>(null)
  const [sourceStart, setSourceStart] = useState<number | null>(null)
  const [dialogExpanded, setDialogExpanded] = useState(false)
  const expanded = dock?.expanded ?? dialogExpanded
  const expandButton = useRef<HTMLButtonElement>(null)
  const annotateButton = useRef<HTMLButtonElement>(null)
  const [actionNotice, setActionNotice] = useState<{ message: string; error?: boolean } | null>(null)
  const toggleExpanded = () => {
    setActionNotice(null)
    if (dock) dock.onExpand()
    else setDialogExpanded(value => !value)
  }
  // selectionchange 监听只订阅一次；源码态与当前预览文本经 ref 读取，始终以最新原文校验真实 Range。
  const sourceView = useRef<{ html: boolean; mode: ArtifactHtmlView; text: string | null }>({ html, mode: 'visual', text: null })
  useEffect(() => {
    const readSelection = (): void => {
      const current = window.getSelection()
      const root = documentText.current
      if (!current || current.isCollapsed || !root || !current.rangeCount
          || !root.contains(current.getRangeAt(0).commonAncestorContainer)) {
        setTextSelection(null)
        return
      }
      const context = sourceView.current
      if (context.html) {
        // 网页成果只认源码视图里的真实选文；定位必须对得上当前归档原文，不接受视觉预览或过期正文。
        const sourceRoot = context.mode === 'source' && context.text !== null
          ? root.querySelector('pre[data-html-view="source"]') : null
        const located = sourceRoot !== null && context.text !== null
          ? readArtifactSourceSelection(sourceRoot, context.text, current) : null
        if (located === null || !located.ok) {
          setTextSelection(null)
          return
        }
        setSourceStart(located.range.start)
        setTextSelection(located.text)
        return
      }
      const text = current.toString()
      setTextSelection(text.trim() ? text : null)
    }
    document.addEventListener('selectionchange', readSelection)
    return () => document.removeEventListener('selectionchange', readSelection)
  }, [])
  const previousArtifact = useMemo(() => {
    const previousCandidateId = selection.candidate?.previousCandidateId
    if (!previousCandidateId) return null
    const previous = bundle.candidates.find(candidate => candidate.candidateId === previousCandidateId)
    if (!previous) return null
    return bundle.artifacts.find(entry => entry.relativePath === artifact.relativePath && previous.evidenceIds.includes(entry.artifactId)) ?? null
  }, [bundle, artifact.relativePath, selection.candidate])
  const [comparing, setComparing] = useState(false)
  const [previousPreview, setPreviousPreview] = useState<ArtifactPreviewState | null>(null)
  useEffect(() => {
    setComparing(false)
    setPreviousPreview(null)
    setTextSelection(null)
    // 换一份成果就回到默认的视觉入口，不让上一份的源码态留到下一份网页上。
    setHtmlView('visual')
    setDialogExpanded(false)
    setActionNotice(null)
    setAnnotating(false)
  }, [artifact.artifactId])
  useEffect(() => {
    setAnnotating(false)
    // 版本/文件/内容切换后旧选文位置不再可信：清掉选区入口，必须按新原文重新选。
    setOpenedQuote(null)
    setTextSelection(null)
    const current = window.getSelection()
    const root = documentText.current
    if (current && current.rangeCount > 0 && root) {
      const ancestor = current.getRangeAt(0).commonAncestorContainer
      if (root.contains(ancestor)) current.removeAllRanges()
    }
  }, [artifact.artifactId, artifact.relativePath, artifact.sha256, facts.version, facts.candidate?.candidateId])
  useEffect(() => {
    if (!comparing || previousArtifact === null) return
    let live = true
    setPreviousPreview({ status: 'reading' })
    void readArtifactPreview(client, missionId, previousArtifact.artifactId).then(state => {
      if (live) setPreviousPreview(state)
    })
    return () => { live = false }
  }, [client, missionId, previousArtifact, comparing])

  // 预览回执按完整读取范围归属：同 ID 不同 SHA/版本或重试一换，旧回执立即失效。
  const [retry, setRetry] = useState(0)
  const readScope = useMemo(() => ({}), [client, missionId, artifact.artifactId, artifact.relativePath, artifact.sha256, facts.version, retry])
  const [loaded, setLoaded] = useState<{ scope: object; state: ArtifactPreviewState } | null>(null)
  const preview: ArtifactPreviewState = loaded?.scope === readScope ? loaded.state : { status: 'reading' }
  const quoteVersion = typeof facts.version === 'number' && Number.isSafeInteger(facts.version) && facts.version >= 1 ? facts.version : null
  const replay = useMemo(() => {
    if (!html || preview.status !== 'ready' || !focusQuote?.sourceRange || quoteVersion === null) return null
    const target = { artifactId: artifact.artifactId, version: quoteVersion, file: artifact.relativePath, sourceText: preview.text }
    if (!artifactSourceQuoteMatches(focusQuote, target)) return null
    const { start, end } = focusQuote.sourceRange
    const key = JSON.stringify([target.artifactId, target.version, target.file, start, end, focusQuote.selector])
    return { key, start, end, target, quote: focusQuote }
  }, [html, preview, focusQuote, quoteVersion, artifact.artifactId, artifact.relativePath])
  // 首次回看直接渲染源码，不先挂载网页；展开或父级重建同一引用都不抢回用户的视图和选区。
  const htmlView = replay && replay.key !== openedQuote?.key ? 'source' : chosenView
  sourceView.current = { html, mode: htmlView, text: preview.status === 'ready' ? preview.text : null }
  useEffect(() => {
    let live = true
    void readArtifactPreview(client, missionId, artifact.artifactId).then(state => {
      if (live) setLoaded({ scope: readScope, state })
    })
    return () => { live = false }
  }, [client, missionId, artifact.artifactId, readScope])

  useEffect(() => {
    if (!replay) { setOpenedQuote(null); return }
    if (openedQuote?.key === replay.key) return
    const pre = documentText.current?.querySelector('pre[data-html-view="source"]')
    const node = pre?.firstChild
    const current = window.getSelection()
    if (!pre || !node || node.nodeType !== Node.TEXT_NODE || node.nextSibling || node.nodeValue !== replay.target.sourceText || !current) return
    // id 只作附加标记；即使无效或重复，也只能选已核对的原始 UTF-16 区间。
    const anchor = locateArtifactElementQuote(replay.quote, replay.target)
    const range = document.createRange()
    range.setStart(node, replay.start)
    range.setEnd(node, replay.end)
    current.removeAllRanges()
    current.addRange(range)
    setHtmlView('source')
    setOpenedQuote({ key: replay.key, selector: anchor?.selector })
    const located = readArtifactSourceSelection(pre, replay.target.sourceText, current)
    setSourceStart(located.ok ? located.range.start : null)
    setTextSelection(located.ok ? located.text : null)
    // 长源码的中点不等于选区；按实际 Range 在阅读器内定位，不推算行高。
    const pane = pre.scrollHeight > pre.clientHeight ? pre : pre.closest('.ln-artifact-document')
    if (pane && typeof range.getBoundingClientRect === 'function') {
      const rect = range.getBoundingClientRect()
      if (rect.height > 0) pane.scrollTop += rect.top - pane.getBoundingClientRect().top - (pane.clientHeight - rect.height) / 2
    }
  }, [replay, openedQuote])

  // Keep unknown writes under their original immutable intent. Reopening the same
  // artifact restores that intent instead of creating another acceptance command.
  const candidateId = facts.candidate?.candidateId ?? null
  const draftKey = JSON.stringify([bundle.mission.threadId, missionId, artifact.artifactId, candidateId])
  const draftIdentity = `${artifact.sha256}\0${facts.candidate?.contentHash ?? 'none'}\0${facts.candidate?.acceptanceCriteria.version ?? 'none'}`
  const [draft, setDraft] = useState<ArtifactReviewDraft | null>(null)
  const [reviewNote, setReviewNote] = useState('')
  const [failure, setFailure] = useState<string | null>(null)
  const [receipt, setReceipt] = useState<LoomReviewRecordReceipt | null>(null)
  const [attempt, setAttempt] = useState<ArtifactReviewAttempt | null>(null)
  const [pending, setPending] = useState(false)
  const writeScope = useRef(0)
  const sending = useRef(false)
  useEffect(() => {
    const recovered = candidateId === null ? null : recallUnconfirmedReviewAttempt(client, missionId, candidateId)
    writeScope.current += 1
    sending.current = false
    const saved = savedDrafts(client).get(draftKey)
    const restored: ArtifactReviewDraft | null = recovered !== null ? {
      candidateId: recovered.candidateId, verdict: recovered.payload.verdict,
      reason: recovered.payload.reason,
      satisfied: recovered.payload.criteriaResults.filter(row => row.satisfied).map(row => row.criterionId)
    } : saved?.identity === draftIdentity && saved.draft !== null ? { ...saved.draft, satisfied: [...saved.draft.satisfied] } : null
    setAttempt(recovered)
    setDraft(restored)
    setReviewNote(restored?.reason ?? (saved?.identity === draftIdentity ? saved.note : ''))
    setFailure(recovered === null ? null : uiAttribute("上次验收结果尚未确认，请核对。"))
    setReceipt(null)
    setPending(false)
    return () => { writeScope.current += 1 }
  }, [client, missionId, artifact.artifactId, candidateId, draftKey, draftIdentity])

  const saveDraft = (value: ArtifactReviewDraft | null): void => {
    setDraft(value)
    setReviewNote(value?.reason ?? '')
    const store = savedDrafts(client)
    if (value === null) store.delete(draftKey)
    else {
      store.delete(draftKey)
      store.set(draftKey, { identity: draftIdentity, draft: { ...value, satisfied: [...value.satisfied] }, note: value.reason })
      // Bound only unsent convenience drafts; unknown write intents live in the
      // separate non-evicting command recovery store and are never discarded here.
      while (store.size > 32) store.delete(store.keys().next().value!)
    }
  }

  // 下载与预览分开（DSH ui-sidebar-documentpreview `src/client/office/index.ts` 同一条分流：
  // 文档预览走 PDF，原件单独交付）。docx 的 PDF 只是渲染产物、pptx 的逐页图不是原件，
  // 有原件就只下发原件；转换产物缺原件时宁可不给下载，也不把 PDF 字节命名成 .docx。
  const download = useMemo(() => artifactDownload(preview, fileName), [preview, fileName])
  const copyText = async (): Promise<void> => {
    const text = textSelection ?? (preview.status === 'ready' ? preview.text : null)
    if (text === null) return
    const scope = writeScope.current
    try {
      await navigator.clipboard.writeText(text)
      if (scope === writeScope.current) setActionNotice({ message: uiAttribute("已复制") })
    } catch {
      if (scope === writeScope.current) setActionNotice({ error: true, message: uiAttribute("未能复制，请选中文字后手动复制。") })
    }
  }
  const startDownload = (): void => {
    if (download === null) return
    const anchor = document.createElement('a')
    let url: string | undefined
    try {
      url = URL.createObjectURL(new Blob([download.bytes as BlobPart], { type: download.mediaType }))
      anchor.href = url
      anchor.download = download.name
      document.body.appendChild(anchor)
      anchor.click()
      setActionNotice({ message: uiAttribute("已发起下载，请查看下载记录。") })
    } catch (error) {
      setActionNotice({ error: true, message: readErrorMessage(error, uiAttribute("无法开始下载")) })
    } finally {
      anchor.remove()
      if (url !== undefined) { const created = url; window.setTimeout(() => URL.revokeObjectURL(created), 1000) }
    }
  }

  // 媒体的 object URL 只随当前归档字节变化：切到另一份成果、重试或关闭浮层都会 revoke。
  const imageUrl = useArtifactMediaUrl(preview.status === 'media' && preview.media.kind === 'image' ? preview.media : null, 'image')
  const videoUrl = useArtifactMediaUrl(preview.status === 'media' && preview.media.kind === 'video' ? preview.media : null, 'video')
  const imageMedia = preview.status === 'media' && preview.media.kind === 'image' ? preview.media : null
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const imageButton = useRef<HTMLButtonElement>(null)
  useEffect(() => { if (imageUrl === null) setLightboxOpen(false) }, [imageUrl])

  const cancelAnnotation = () => {
    setAnnotating(false)
    annotateButton.current?.focus({ preventScroll: true })
  }
  const screen = useViewerFullscreen(() => {
    if (lightboxOpen) { setLightboxOpen(false); return true }
    if (annotating) { cancelAnnotation(); return true }
    return false
  })
  const docked = !!dock
  useLayoutEffect(() => {
    if (!docked || !screen.full) return
    const app = screen.host.current?.closest('.ln-app')
    const siblings = app?.querySelectorAll<HTMLElement>('.ln-topbar, .ln-frame > :not(.ln-inspector)')
    const locked = Array.from(siblings ?? []).filter(node => !node.hasAttribute('inert'))
    for (const node of locked) node.setAttribute('inert', '')
    return () => { for (const node of locked) node.removeAttribute('inert') }
  }, [docked, screen.full, screen.host])
  useEffect(() => {
    if (!docked) return
    const node = screen.host.current
    node?.focus({ preventScroll: true })
    // A closing search/run dialog may still restore its trigger after this commit.
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === fallbackFocus || document.activeElement === document.body) node?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [docked, screen.host, fallbackFocus])
  const closeReader = () => {
    if (screen.full) screen.close()
    onClose()
  }
  const fallbackToPanel = () => {
    if (!expanded) toggleExpanded()
    setActionNotice({ message: uiAttribute('无法进入全屏，已展开面板。') })
  }
  const escapeInside = (event: KeyboardEvent) => {
    // Fullscreen and nested viewers own their Escape listeners in the capture phase.
    if (event.isComposing || event.keyCode === 229 || event.repeat || lightboxOpen || screen.full || document.fullscreenElement
        || screen.host.current?.querySelector('.ln-reader[data-full=true]')) return true
    if (annotating) { cancelAnnotation(); return true }
    if (expanded) { toggleExpanded(); expandButton.current?.focus({ preventScroll: true }); return true }
    return false
  }
  // 只有真实静态图片进入首批精确区域批注；HTML 不把外框当元素坐标，保持原预览与选文引用。
  const imageReady = preview.status === 'media' && preview.media.kind === 'image' && imageUrl !== null
  const canAnnotate = typeof onQuote === 'function' && contextAvailable && imageReady && quoteVersion !== null
  useEffect(() => {
    if (!canAnnotate) setAnnotating(false)
  }, [canAnnotate])
  const quoteToThread = (quote: ArtifactQuote): void => {
    if (!contextAvailable || !onQuote) return
    if (screen.full) screen.close()
    onQuote(quote)
    setTextSelection(null)
    setAnnotating(false)
  }

  const toggleCriterion = (criterionId: string): void => {
    if (draft !== null) saveDraft({ ...draft, satisfied: draft.satisfied.includes(criterionId)
      ? draft.satisfied.filter(id => id !== criterionId) : [...draft.satisfied, criterionId] })
  }

  const record = async (): Promise<void> => {
    // This path is only entered by an explicit user action, never by opening a file.
    if (sending.current || pending || !contextAvailable || facts.candidate === null || receipt !== null) return
    const scope = writeScope.current
    const current = (): boolean => scope === writeScope.current
    let intent = attempt ?? recallUnconfirmedReviewAttempt(client, missionId, facts.candidate.candidateId)
    if (intent === null && (draft === null || draft.candidateId !== facts.candidate.candidateId || !facts.latest || !facts.reviewable)) {
      setFailure(uiAttribute("这份成果现在不可提交，请刷新记录后再决定"))
      return
    }
    sending.current = true
    setPending(true)
    setFailure(null)
    try {
      if (intent === null) {
        intent = prepareArtifactReviewAttempt(missionId, facts, draft!)
        rememberUnconfirmedReviewAttempt(client, intent)
      }
      setAttempt(intent)
      const outcome = await sendArtifactReviewAttempt(client, intent)
      if (outcome.state === 'completed') {
        discardUnconfirmedReviewAttempt(client, intent, 'confirmed_receipt')
        savedDrafts(client).delete(draftKey)
        if (!current()) return
        setReceipt(outcome.receipt)
        setAttempt(null)
        setDraft(null)
        setReviewNote('')
        try { await onRefresh() } catch (error) {
          if (current()) setFailure(uiAttribute("验收已记录，但列表刷新失败：")+readErrorMessage(error, uiAttribute("请稍后刷新")))
        }
      } else if (outcome.state === 'rejected') {
        discardUnconfirmedReviewAttempt(client, intent, 'confirmed_rejection')
        if (!current()) return
        setAttempt(null)
        setFailure(artifactReviewRejectionMessage(outcome.code, outcome.message))
      } else if (current()) {
        setFailure(outcome.message+uiAttribute("。请核对上次提交。"))
      }
    } catch (error) {
      if (current()) setFailure(readErrorMessage(error, uiAttribute("暂时不能提交验收")))
    } finally {
      if (current()) { sending.current=false; setPending(false) }
    }
  }

  // 退回重做只对阶段审查受阻开放：真实写已准入的 loom.task.release，missionId/taskId
  // 只取当前浮层投影里的真任务；写成功后 await onRefresh()，界面只信重读后的状态。
  // 失败沿用现有错误位（setFailure + readErrorMessage），不新增第二套状态机。
  const releaseRework = async (): Promise<void> => {
    const task = facts.task
    if (!contextAvailable || task === null) return
    setFailure(null)
    try {
      await releaseStageReviewRework({ rpc: client, missionId, taskId: task.taskId, refresh: onRefresh })
    } catch (error) {
      setFailure(readErrorMessage(error, uiAttribute("暂时不能退回重做")))
    }
  }

  const unavailableText = (reason: 'too_large' | 'binary' | 'not_archived'): string =>
    reason === 'too_large' ? uiAttribute("该文件较大，暂不支持预览。")
      : reason === 'binary' ? uiAttribute("这是二进制文件，不展示正文。")
        : uiAttribute("这份成果没有归档内容，只能看登记信息。")

  const documentBody = preview.status === 'reading'
    ? <div className="ln-artifact-state" data-state="reading" role="status">{uiAttribute("正在读取正文…")}</div>
    : preview.status === 'unavailable'
      ? <div className="ln-artifact-state" data-state="unavailable" data-reason={preview.reason}>
          {unavailableText(preview.reason)}
          {/* 网页的归档副本超过 256 KiB 上限时 Core 不交正文（crates/loom-core/src/loom.rs:3889-3896）：
              这里不造假预览；「当前工作区里的同名文件」是唯一真实的回退，是否有端口由入口自己判断。 */}
          {html && preview.reason === 'too_large' && workspaceReference !== null && <>
            <p className="ln-artifact-fact-note">超上限的是归档副本：Core 不会把更大的归档正文交给界面，这里不显示归档预览。</p>
            <ArtifactWorkspacePreviewEntry threadId={bundle.mission.threadId} reference={workspaceReference} onOpened={closeReader}/>
          </>}
        </div>
      : preview.status === 'error'
        ? <div className="ln-artifact-state" data-state="error" role="alert">
            <span>{uiAttribute("内容读取失败：")}{preview.message}</span>
            {download?.source === 'original' && <p className="ln-artifact-fact-note">{uiAttribute("此文件暂不支持在线预览，可下载到本机查看。")}</p>}
            <button type="button" className="ln-artifact-retry" onClick={() => setRetry(value => value + 1)}>{uiAttribute("重试")}</button>
          </div>
        : preview.status === 'pptx'
          ? <ArtifactPptxPreview preview={preview.pptx} fileName={fileName}/>
        : preview.status === 'media'
          ? preview.media.kind === 'pdf'
            ? <ArtifactPdfPreview bytes={preview.media.bytes} fileName={fileName}/>
            : preview.media.kind === 'spreadsheet'
              ? <ArtifactXlsxPreview bytes={preview.media.bytes} fileName={fileName}/>
              : preview.media.kind === 'video'
                ? videoUrl === null
                  ? <div className="ln-artifact-state" data-state="reading" role="status">{uiAttribute("正在准备视频…")}</div>
                  : <div className="ln-artifact-media" data-media={preview.media.mediaType}>
                      <video className="ln-artifact-video" src={videoUrl} controls playsInline preload="metadata" aria-label={fileName}/>
                      <p className="ln-artifact-image-hint">{preview.media.mediaType}</p>
                    </div>
                : imageUrl === null
                // 字节已经解码，但 object URL 还没就绪：这是短暂的过渡态，不是「没有图」。
                ? <div className="ln-artifact-state" data-state="reading" role="status">{uiAttribute("正在准备图片…")}</div>
                : <div className="ln-artifact-media" data-media={preview.media.mediaType}>
                    <div className="ln-artifact-ann-surface">
                      <button
                        ref={imageButton} type="button" className="ln-artifact-image-button"
                        title={uiAttribute("放大查看")} aria-label={uiAttribute("放大查看 {0} · 按 Esc 关闭", fileName)}
                        onClick={() => { if (!annotating) setLightboxOpen(true) }}
                      >
                        <img className="ln-artifact-image" src={imageUrl} alt={fileName}/>
                      </button>
                      {canAnnotate && annotating && quoteVersion !== null && <ArtifactAnnotation
                        key={JSON.stringify([missionId, artifact.artifactId, artifact.sha256, quoteVersion, 'img'])}
                        artifactId={artifact.artifactId} version={quoteVersion} sha256={artifact.sha256} file={artifact.relativePath}
                        onCancel={cancelAnnotation} onQuote={quoteToThread}
                      />}
                    </div>
                    <p className="ln-artifact-image-hint">{preview.media.mediaType} {uiAttribute("· 点击图片放大")}</p>
                  </div>
          : markdown
            // 非对比阅读直接走对话侧同一个 AgentMarkdown（Mermaid/KaTeX/OpenUI 一条链）：它自己就带
            // `ln-markdown` 外壳，所以这里不再套第二层；对比阅读仍用带 remarkDiff 的 ReactMarkdown。
            ? comparing
              ? <div className="ln-markdown">
                  {previousPreview?.status === 'reading' && <div className="ln-artifact-state">{uiAttribute("正在读取上一版…")}</div>}
                  {previousPreview && !['reading', 'error', 'ready'].includes(previousPreview.status) && <div className="ln-artifact-state" role="status">{uiAttribute("上一版没有可比较的文本。")}</div>}
                  {previousPreview?.status === 'error' && <div className="ln-artifact-state" role="alert">{previousPreview.message}</div>}
                  {previousPreview?.status === 'ready' && <ReactMarkdown
                      remarkPlugins={[[remarkGfm, { singleTilde: false }], remarkDiff]}
                      skipHtml
                      disallowedElements={['img', 'iframe', 'object', 'embed', 'script', 'style']}
                      unwrapDisallowed
                      urlTransform={defaultUrlTransform}
                    >{stripLeadingHeading(markdownDiff(previousPreview.text, preview.text))}</ReactMarkdown>}
                </div>
              : <AgentMarkdown text={stripLeadingHeading(preview.text)}/>
            : html && htmlView === 'visual'
              ? preview.text.trim() === ''
                ? <div className="ln-artifact-state" data-state="unavailable" data-reason="empty">这份网页没有内容。</div>
                : <>
                    <ArtifactHtmlFrame text={preview.text} fileName={fileName}/>
                    {workspaceReference !== null && <ArtifactWorkspacePreviewEntry threadId={bundle.mission.threadId} reference={workspaceReference} onOpened={closeReader}/>}
                  </>
              : <pre className="ln-artifact-text" data-html-view={html ? 'source' : undefined}
                  data-html-element-anchor={replay && openedQuote?.key === replay.key && sourceStart === replay.start
                    && textSelection === replay.quote.text ? openedQuote.selector : undefined}>{preview.text}</pre>

  // 可写入口只有一种条件：候选是链头且尚无评审；已有回执则一律锁住。
  const candidate = facts.candidate
  const versionLabel = artifactVersionLabel(facts)
  const canSubmit = contextAvailable && !pending && receipt === null && (attempt !== null || (draft !== null && facts.reviewable && facts.latest && reviewDraftComplete(draft, facts)))
  const documentTitle = preview.status === 'ready' && markdown ? /^\s*#\s+(.+)$/mu.exec(preview.text)?.[1] ?? fileName : fileName

  const Title = dock ? 'h2' : Dialog.Title
  const expandLabel = expanded ? uiAttribute('还原面板') : uiAttribute('展开面板')
  const fullLabel = screen.full ? uiAttribute('退出全屏') : uiAttribute('全屏查看')
  const content = <>
          <header className="ln-artifact-head">
            {dock ? <button type="button" title={uiAttribute('返回工作空间')} aria-label={uiAttribute('返回工作空间')}
              onClick={() => { if (screen.full) screen.close(); dock.onBack() }}><Icon name="left" size={16}/></button> : <Icon name="file" size={16}/>}
            <Title className="ln-artifact-title" title={artifact.relativePath}>{fileName}</Title>
            {versionLabel !== null
              && <span className="ln-artifact-version" data-latest={facts.latest ? 'true' : 'false'}>
                {versionLabel}
              </span>}
            <span className="ln-artifact-head-actions">
              {html && preview.status === 'ready' && <ArtifactHtmlViewSwitch mode={htmlView} onChange={next => {
                setHtmlView(next); setTextSelection(null); setActionNotice(null)
                if (openedQuote) setOpenedQuote({ key: openedQuote.key })
              }}/>}
              {canAnnotate && <button
                ref={annotateButton} type="button" className="ln-artifact-download" data-testid="artifact-annotate"
                data-active={annotating ? 'true' : 'false'} aria-pressed={annotating}
                title={annotating ? uiAttribute("退出批注") : uiAttribute("批注")}
                aria-label={annotating ? uiAttribute("退出批注") : uiAttribute("批注")}
                onClick={() => setAnnotating(value => !value)}
              ><Icon name="pin" size={16}/><span>{annotating ? uiAttribute("退出批注") : uiAttribute("批注")}</span></button>}
              {!screen.full && <button type="button" ref={expandButton} className="ln-artifact-download" aria-pressed={expanded}
                title={expandLabel} aria-label={expandLabel} onClick={toggleExpanded}><Icon name={expanded ? 'panel' : 'expand'} size={16}/></button>}
              <button type="button" className="ln-artifact-download" aria-pressed={screen.full} title={fullLabel} aria-label={fullLabel}
                onClick={event => {
                  if (screen.full) { screen.close(); return }
                  const node = screen.host.current
                  if (document.fullscreenElement || (typeof node?.requestFullscreen !== 'function' && typeof node?.showPopover !== 'function')) {
                    fallbackToPanel()
                    return
                  }
                  setActionNotice(null)
                  event.currentTarget.focus({ preventScroll: true })
                  screen.open(fallbackToPanel)
                }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
                  <path d={screen.full ? 'M9 3v6H3m12-6v6h6M9 21v-6H3m12 6v-6h6' : 'M9 3H3v6m12-6h6v6M9 21H3v-6m12 6h6v-6'}/>
                </svg>
              </button>
              {(preview.status === 'ready' || textSelection) && <>
                <button type="button" className="ln-artifact-download"
                  aria-label={textSelection ? uiAttribute("复制所选文字") : uiAttribute("复制全文")}
                  title={textSelection ? uiAttribute("复制所选文字") : uiAttribute("复制全文")}
                  onMouseDown={event => event.preventDefault()} onClick={() => { void copyText() }}><Icon name="copy" size={16}/></button>
                {onQuote && contextAvailable && preview.status === 'ready' && !comparing && (!html || htmlView === 'source')
                  && quoteVersion !== null && textSelection && <button type="button" className="ln-artifact-download"
                  title={uiAttribute("引用所选文字")} aria-label={uiAttribute("引用所选文字")}
                  onMouseDown={event => event.preventDefault()} onClick={() => {
                    const selection = window.getSelection()
                    const version = quoteVersion
                    const root = documentText.current
                    if (!selection || selection.rangeCount !== 1 || selection.isCollapsed || !root || version === null) return
                    const range = selection.getRangeAt(0)
                    if (!root.contains(range.commonAncestorContainer)) return
                    if (html) {
                      // 源码选文：再次对真实 Range 与当前归档原文核验，版本切换/选区失效/迟到预览都不引用。
                      if (htmlView !== 'source' || preview.status !== 'ready') return
                      const sourceRoot = root.querySelector('pre[data-html-view="source"]')
                      const located = readArtifactSourceSelection(sourceRoot, preview.text, selection)
                      if (!located.ok) return
                      const quote = htmlSourceQuote({
                        artifactId: artifact.artifactId, version, file: artifact.relativePath,
                        sourceText: preview.text, start: located.range.start, end: located.range.end, text: located.text
                      })
                      if (quote === null) return
                      quoteToThread(quote)
                      return
                    }
                    const text = range.toString()
                    if (!text.trim()) return
                    quoteToThread({ artifactId: artifact.artifactId, version, kind: 'text', text })
                  }}><Icon name="quote" size={16}/><span>{uiAttribute("引用")}</span></button>}
              </>}
              {openShare !== null && contextAvailable && <button
                type="button" className="ln-artifact-download" data-testid="artifact-share"
                title={uiAttribute("分享")} aria-label={uiAttribute("分享成果")}
                onClick={event => {
                  // The shared dialog lives outside the fullscreen subtree.
                  if (screen.full) { screen.close(); event.currentTarget.focus({ preventScroll: true }) }
                  openShare({ mode: 'artifact', source: { kind: 'artifact', missionId, artifactId: artifact.artifactId }, title: fileName, threadId: bundle.mission.threadId })
                }}
              ><Icon name="globe" size={16}/><span>{uiAttribute("分享")}</span></button>}
              {markdown && previousArtifact !== null && <button
                type="button" className="ln-artifact-download" title={uiAttribute("对比上一版")} aria-label={uiAttribute("对比上一版")}
                data-active={comparing ? 'true' : 'false'}
                onClick={() => setComparing(value => !value)}
              ><Icon name="branch" size={16}/><span>{comparing ? uiAttribute("关闭对比") : uiAttribute("版本对比")}</span></button>}
              {download !== null && <button
                type="button" className="ln-artifact-download" data-source={download.source}
                title={download.source === 'original' ? uiAttribute("下载原件") : uiAttribute("下载文件")}
                aria-label={download.source === 'original' ? uiAttribute("下载原件") : uiAttribute("下载文件")}
                onClick={startDownload}
              ><Icon name="download" size={16}/><span>{download.source === 'original' ? uiAttribute("下载原件") : uiAttribute("下载")}</span></button>}
              <button type="button" className="ln-artifact-close" data-testid="artifact-close" title={uiAttribute("关闭")}
                aria-label={dock ? uiAttribute('关闭右侧面板') : uiAttribute('关闭成果正文')} onClick={closeReader}>
                <Icon name="close" size={16}/>
              </button>
            </span>
          </header>

          {actionNotice && <p className="ln-artifact-action-notice" role={actionNotice.error ? 'alert' : 'status'}>{actionNotice.message}</p>}
          {!contextAvailable && <div className="ln-artifact-state" role="alert">{uiAttribute("工作记录已更新，请刷新后再验收。")}<button type="button" className="ln-artifact-retry" onClick={()=>{void onRefresh().catch(error=>setFailure(readErrorMessage(error, uiAttribute("刷新失败"))))}}>{uiAttribute("刷新记录")}</button></div>}
          <div className="ln-artifact-body">
            <div className="ln-artifact-document">
              <header className="ln-artifact-doc-heading">
                {documentTitle !== fileName && <h2 className="ln-artifact-doc-title">{documentTitle}</h2>}
                <small className="ln-artifact-doc-meta">{bundle.mission.title} · {new Date(artifact.createdAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })} {uiAttribute("更新")}</small>
              </header>
              <div ref={documentText} className="ln-artifact-selectable">{documentBody}</div>
            </div>

            <aside className="ln-artifact-context" aria-label={uiAttribute("验收上下文")}>
              <h3 className="ln-artifact-context-title">{uiAttribute("验收")}</h3>
              {facts.task?.description && <details className="ln-artifact-criteria"><summary className="ln-artifact-criteria-head">{uiAttribute("任务要求")}</summary><p className="ln-artifact-fact-note">{facts.task.description}</p></details>}

              <div className="ln-artifact-fact" data-fact="task">
                <span className="ln-artifact-fact-label">{uiAttribute("相关任务")}</span>
                <span className="ln-artifact-fact-value">
                  {facts.task === null ? uiAttribute("未关联任务") : facts.task.title}
                </span>
                {facts.task !== null && <span className="ln-artifact-badge" data-state={facts.task.status}>
                  {taskStatusLabel(facts.task.status)}
                </span>}
              </div>

              <ArtifactReviewStatus kind={facts.reviewKind}/>
              {facts.reviewKind === 'blocked' && <ArtifactReviewBlockedNotice
                reason={facts.task?.blockedReason ?? null}
                onRefresh={() => { void onRefresh().catch(error => setFailure(readErrorMessage(error, uiAttribute("刷新失败")))) }}
                onReleaseRework={!contextAvailable || facts.task === null ? null : releaseRework}
              />}

              <details className="ln-artifact-metadata"><summary>{uiAttribute("文件信息")}</summary>              <div className="ln-artifact-fact" data-fact="artifact">
                <span className="ln-artifact-fact-label">{uiAttribute("档案")}</span>
                <span className="ln-artifact-fact-value" title={artifact.relativePath}>{artifact.relativePath}</span>
                <span className="ln-artifact-fact-note">
                  {artifactSizeLabel(artifact.sizeBytes)} · {artifact.sha256.slice(0, 12)}
                </span>
              </div>
</details>

              {facts.candidate !== null && <>
                <div className="ln-artifact-fact" data-fact="verification">
                  <span className="ln-artifact-fact-label">{uiAttribute("检查结果")}</span>
                  <span className="ln-artifact-badge" data-state={facts.candidate.verificationStatus}>
                    {verificationLabel(facts.candidate.verificationStatus)}
                  </span>
                </div>
                <div className="ln-artifact-fact" data-fact="acceptance">
                  <span className="ln-artifact-fact-label">{uiAttribute("你的验收")}</span>
                  <span className="ln-artifact-badge" data-state={facts.candidate.acceptanceStatus}>
                    {acceptanceLabel(facts.candidate.acceptanceStatus)}
                  </span>
                </div>
              </>}

              <details className="ln-artifact-criteria">
                <summary className="ln-artifact-criteria-head">
                  {uiAttribute("验收标准")}</summary>
                {facts.criteria.length === 0
                  ? <p className="ln-artifact-fact-note">{uiAttribute("尚未设置验收标准。")}</p>
                  : <ul className="ln-artifact-criteria-list">
                      {facts.criteria.map(criterion => <li key={criterion.criterionId} className="ln-artifact-criterion">

                        <span className="ln-artifact-criterion-text">{criterion.text}</span>
                      </li>)}
                    </ul>}
              </details>

              {receipt !== null
                ? <div className="ln-artifact-review-record" data-verdict={receipt.review.verdict} role="status">
                    <p>{uiAttribute("验收已记录：")}{receipt.review.verdict === 'accepted' ? uiAttribute("通过") : uiAttribute("退回")} · {receipt.review.reason}</p>
                    <p className="ln-artifact-fact-note">
                      {uiAttribute("任务状态：")}{taskStatusLabel(receipt.taskStatus)} {uiAttribute("· 候选：")}{acceptanceLabel(receipt.candidateAcceptanceStatus)}
                    </p>
                  </div>
                : facts.review !== null
                  ? <div className="ln-artifact-review-record" data-verdict={facts.review.verdict}>
                      <p>{uiAttribute("验收结论：")}{facts.review.verdict === 'accepted' ? uiAttribute("通过") : uiAttribute("退回")} · {facts.review.reason}</p>
                      {facts.review.criteriaResults.map(result => <p key={result.criterionId} className="ln-artifact-fact-note">
                        {result.criterionId} · {result.satisfied ? uiAttribute("满足") : uiAttribute("未满足")}
                      </p>)}
                    </div>
                  : null}

              {facts.candidate === null
                ? <p className="ln-artifact-fact-note">{uiAttribute("这份文件尚未提交审核。")}</p>
                : !facts.latest
                  ? <p className="ln-artifact-fact-note">{uiAttribute("这是历史版本，请查看最新版本后再验收。")}</p>
                  : null}

              {contextAvailable && candidate !== null && facts.latest && facts.reviewable && facts.review === null && receipt === null && attempt === null && draft === null
                && <div className="ln-artifact-review-composer">
                  <textarea aria-label={uiAttribute("审阅意见草稿")} placeholder={uiAttribute("写下审阅意见…")} value={reviewNote} onChange={event => {
                    const note=event.target.value; setReviewNote(note)
                    const store=savedDrafts(client); store.delete(draftKey)
                    store.set(draftKey,{identity:draftIdentity,draft:null,note})
                    while(store.size>32)store.delete(store.keys().next().value!)
                  }} rows={2}/>
                  <div className="ln-artifact-actions">
                  <button
                    type="button" className="ln-artifact-accept" disabled={pending}
                    onClick={() => { setFailure(null); saveDraft({ ...newReviewDraft(candidate.candidateId, 'accepted'), reason: reviewNote }) }}
                  >{uiAttribute("接受")}</button>
                  <button
                    type="button" className="ln-artifact-reject" disabled={pending}
                    onClick={() => { setFailure(null); saveDraft({ ...newReviewDraft(candidate.candidateId, 'rejected'), reason: reviewNote }) }}
                  >{uiAttribute("退回")}</button>
                  </div>
                </div>}

              {attempt !== null && <p className="ln-artifact-fact-note" role="status">{uiAttribute("请先核对上次提交，再修改验收意见。")}</p>}
              {draft !== null && candidate !== null && (facts.reviewable || attempt !== null) && <form
                className="ln-artifact-review-form"
                data-verdict={draft.verdict}
                onSubmit={event => { event.preventDefault(); void record() }}
              >
                <fieldset className="ln-artifact-review-criteria" disabled={pending || attempt !== null || !contextAvailable}>
                  <legend>{uiAttribute("逐条确认（接受需全部勾选）")}</legend>
                  {facts.criteria.length === 0
                    ? <p className="ln-artifact-fact-note">{uiAttribute("尚无逐条标准，请写明验收理由。")}</p>
                    : facts.criteria.map(criterion => <label key={criterion.criterionId} className="ln-artifact-criterion">
                        <input
                          type="checkbox"
                          checked={draft.satisfied.includes(criterion.criterionId)}
                          onChange={() => toggleCriterion(criterion.criterionId)}
                        />

                        <span className="ln-artifact-criterion-text">{criterion.text}</span>
                      </label>)}
                </fieldset>
                <label className="ln-artifact-review-reason-label" htmlFor="ln-artifact-reason">{uiAttribute("验收理由（必填）")}</label>
                <textarea
                  id="ln-artifact-reason"
                  readOnly={pending || attempt !== null || !contextAvailable}
                  className="ln-artifact-review-reason"
                  rows={3}
                  value={draft.reason}
                  placeholder={uiAttribute("说明接受或退回的理由…")}
                  onChange={event => { if (draft !== null) saveDraft({ ...draft, reason: event.target.value }) }}
                />
                <div className="ln-artifact-actions">
                  <button type="submit" className="ln-artifact-accept" disabled={!canSubmit}>
                    {pending ? uiAttribute("正在核对…") : attempt !== null ? uiAttribute("核对上次提交") : draft.verdict === 'accepted' ? uiAttribute("确认接受") : uiAttribute("确认退回")}
                  </button>
                  <button
                    type="button" disabled={pending || attempt !== null}
                    onClick={() => { saveDraft(null); setFailure(null) }}
                  >{uiAttribute("取消")}</button>
                </div>
              </form>}

              {failure !== null && <div className="ln-artifact-error" role="alert">{failure}</div>}
            </aside>
          </div>
  </>
  const host = {
    ref: screen.host, tabIndex: -1, 'aria-busy': pending,
    'data-expanded': expanded || screen.full || undefined, 'data-full': screen.full || undefined
  }
  return <>
    {dock ? <div {...host} className="ln-artifact-reader" data-docked="true" role={screen.full ? 'dialog' : 'region'}
      aria-modal={screen.full || undefined}
      aria-label={fileName} onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return
        event.stopPropagation()
        event.preventDefault()
        if (!escapeInside(event.nativeEvent)) {
          if (dock.returnOnEscape) dock.onBack()
          else onClose()
        }
      }}>{content}</div> : <Dialog.Root open onOpenChange={next => { if (!next) closeReader() }}>
      <Dialog.Portal>
        <div className="ln-portal" data-theme={theme}>
          <Dialog.Overlay className="ln-artifact-overlay"/>
          <Dialog.Content {...host} className="ln-artifact-dialog ln-artifact-reader" aria-describedby={undefined}
            onEscapeKeyDown={event => { if (escapeInside(event)) event.preventDefault() }}
            onCloseAutoFocus={event => {
              event.preventDefault()
              const target = fallbackFocus?.isConnected ? fallbackFocus : opener.current
              if (target?.isConnected && target !== document.body) target.focus({ preventScroll: true })
            }}>{content}</Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>}
    {/* Fullscreen hides document-level portals. Keep the lightbox above the same trusted host. */}
    {imageMedia !== null && imageUrl !== null && <Dialog.Root open={lightboxOpen} onOpenChange={setLightboxOpen}>
      <Dialog.Portal container={screen.full ? screen.host.current : undefined}>
        <div className="ln-portal" data-theme={theme}>
          <Dialog.Overlay className="ln-artifact-lightbox-overlay"/>
          <Dialog.Content className="ln-artifact-lightbox" aria-describedby={undefined}
            onCloseAutoFocus={event => { if (imageButton.current?.isConnected) { event.preventDefault(); imageButton.current.focus({ preventScroll: true }) } }}>
            <Dialog.Title className="ln-artifact-lightbox-title">{fileName}</Dialog.Title>
            <img className="ln-artifact-lightbox-image" src={imageUrl} alt={fileName}/>
            <Dialog.Close className="ln-artifact-lightbox-close" aria-label={uiAttribute("关闭图片预览")}>
              <Icon name="close" size={16}/>
            </Dialog.Close>
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>}
  </>
}
