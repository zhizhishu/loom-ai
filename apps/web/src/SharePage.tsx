// 公开分享页（线 S·S2，照 mikka-current@1cdc4575 components/artifacts/artifact-shared.tsx 的
// 匿名只读结构）。路由 `/s/<token>` 由 S1 的 shares 路由回本 SPA 入口；本页不做任何登录初始化，
// 只用一次匿名 fetch 读 `/api/v1/shares/public/{token}`；失效/撤销/未知一律同一个 404 人话页，
// 不区分也不猜测原因（与 S1 合同一致：`share_unavailable`）。`/s/<token>` 外壳本身仍是 SPA 的
// 200 页面（lib.rs 的 index 路由），404 只发生在 metadata/frame/file 三个公开端点上。
// 网页成果（Canvas：单文件 text/html）走 S1 的 `/s/<token>/frame` 沙箱（allow-scripts，无同源/
// 弹窗/表单），本页只负责挂 iframe，并按视口定高把可交互页面整块留给访客。
import { useEffect, useRef, useState } from 'react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { browserGeneralPreferences } from './general-preferences'
import { createLoginLanguagePreferences } from './login-language'
import { observeInterfaceLanguage, useUiText } from '../../desktop/src/renderer/src/interface-language'
import { readPublicShare, type PublicShareContent } from './shares-client'
import { formatByteSize } from '../../desktop/src/renderer/src/ui-model'
import './shares.css'

type PublicPageState =
  | { phase: 'reading' }
  | { phase: 'ready'; content: PublicShareContent }
  | { phase: 'unavailable' }
  | { phase: 'error' }

/** Canvas 分享（单文件网页）按视口定高：`100dvh` 是收起地址栏后的真实可视高度，手机上不会把页面
 *  底部压进浏览器工具栏（那里点不到指针事件）。不支持 `dvh` 的浏览器会忽略这两条内联声明，回落到
 *  shares.css 的 `min-height:100vh`；markdown/副本清单等文档类分享不套这个高度，保持自然流式布局。 */
const CANVAS_VIEWPORT_STYLE = {
  height: '100dvh',
  minHeight: '100dvh',
}

function SharePage({ token }: { token: string }): React.JSX.Element {
  const t = useUiText()
  // 公开访客的语言偏好只读本机保存的那份（与登录页同一来源），读不到就中文。
  const languageRef = useRef(createLoginLanguagePreferences(browserGeneralPreferences(null)).api)
  useEffect(() => observeInterfaceLanguage(languageRef.current), [])
  const [state, setState] = useState<PublicPageState>({ phase: 'reading' })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true
    setState({ phase: 'reading' })
    void fetch(`/api/v1/shares/public/${encodeURIComponent(token)}`, { cache: 'no-store', credentials: 'omit' })
      .then(async response => {
        if (response.status === 404) {
          await response.body?.cancel().catch(() => {})
          return { unavailable: true as const }
        }
        if (!response.ok) throw new Error(`share_http_${response.status}`)
        const content = readPublicShare(await response.json().catch(() => null))
        if (content === null) throw new Error('share_invalid')
        return { unavailable: false as const, content }
      })
      .then(outcome => {
        if (!live) return
        if (outcome.unavailable) setState({ phase: 'unavailable' })
        else setState({ phase: 'ready', content: outcome.content })
      })
      .catch(() => { if (live) setState({ phase: 'error' }) })
    return () => { live = false }
  }, [token, attempt])

  return <main className="public-share" data-testid="public-share"
    style={state.phase === 'ready' && state.content.framePath !== null ? CANVAS_VIEWPORT_STYLE : undefined}>
    {state.phase === 'ready'
      ? <>
          <header className="public-share-head">
            <div className="public-share-titles">
              <h1>{state.content.title === '' ? t('分享的内容') : state.content.title}</h1>
              <p className="public-share-meta">{t('只读页面')} · {t('通过 LOOM 分享')}</p>
            </div>
          </header>
          <section className="public-share-content" aria-label={t('分享的内容')}>
            {state.content.framePath !== null
              ? <iframe className="public-share-frame" src={state.content.framePath} sandbox="allow-scripts"
                  title={state.content.title === '' ? t('分享的内容') : state.content.title}
                  referrerPolicy="no-referrer" />
              : state.content.markdown !== null
                ? <div className="public-share-card public-share-markdown">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml
                      disallowedElements={['img', 'iframe', 'object', 'embed', 'script', 'style']}
                      unwrapDisallowed urlTransform={defaultUrlTransform}>
                      {state.content.markdown}
                    </ReactMarkdown>
                  </div>
                : state.content.entries.length > 0
                  ? <div className="public-share-card">
                      <ul className="public-share-entries">
                        {state.content.entries.map(entry => <li
                          className={`public-share-entry${entry.directory ? ' is-directory' : ''}`} key={entry.name}>
                          <span className="public-share-entry-name">{entry.name}</span>
                          {entry.size !== null && <small>{formatByteSize(entry.size)}</small>}
                          {/* href 是 S1 提供的冻结内容端点（`/` 开头已在校验时收窄）；目录行不带链接。 */}
                          {!entry.directory && entry.href !== null && <a className="public-share-entry-open"
                            href={entry.href} target="_blank" rel="noreferrer noopener">{t('打开')}</a>}
                        </li>)}
                      </ul>
                    </div>
                  : <div className="public-share-card"><p className="public-share-note">{t('这份分享没有可显示的内容。')}</p></div>}
          </section>
        </>
      : state.phase === 'unavailable'
        ? <div className="public-share-center" data-testid="public-share-unavailable">
            <div className="public-share-card public-share-unavailable">
              <strong>{t('这个链接已经失效。')}</strong>
              <p>{t('链接可能已过期，或者分享已被停止。')}</p>
            </div>
          </div>
        : state.phase === 'error'
          ? <div className="public-share-center">
              <div className="public-share-card public-share-unavailable">
                <strong>{t('暂时无法连接，请稍后重试。')}</strong>
                <button type="button" className="public-share-retry" onClick={() => setAttempt(value => value + 1)}>
                  {t('重试')}
                </button>
              </div>
            </div>
          : <div className="public-share-center" role="status" aria-busy="true">
              <div className="public-share-card"><p className="public-share-note">{t('加载中')}</p></div>
            </div>}
  </main>
}

export default SharePage
