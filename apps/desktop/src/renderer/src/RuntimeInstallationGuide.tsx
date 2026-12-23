import './runtime-installation-guide.css'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { DialogControlIcon } from './AppDialog'
import { writeClipboardText } from './clipboard'
import { runtimeInstallGuide } from './runtime-install-guide'
import { UiText, uiAttribute } from './interface-language'

function GuideLink({ href, children }: { href: string; children: ReactNode }): React.JSX.Element {
  return <a className="runtime-guide-link" href={href} target="_blank" rel="noopener noreferrer">{children}<span aria-hidden="true">↗</span></a>
}

function Command({ command, label }: { command: string; label: string }): React.JSX.Element {
  const [feedback, setFeedback] = useState('')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
  const copy = async (): Promise<void> => {
    if (timer.current) clearTimeout(timer.current)
    setFeedback(await writeClipboardText(command) ?uiAttribute("已复制") :uiAttribute("复制失败，请手动选择命令"))
    timer.current = setTimeout(() => setFeedback(''), 2500)
  }
  return <div className="runtime-guide-command">
    <span aria-hidden="true">$</span><code>{command}</code>
    <button type="button" className="runtime-guide-copy" aria-label={uiAttribute("复制 {0}", String(label))} onClick={() => void copy()}>
      {feedback ===uiAttribute("已复制") ? uiAttribute("已复制") : feedback ? uiAttribute("复制失败") : uiAttribute("复制")}
    </button>
    <span className="sr-only" role="status">{feedback}</span>
  </div>
}

export function RuntimeInstallationGuide({ id, label, guide, mode, busy, checking, feedback, onCheck }: {
  id: string
  label: string
  guide: NonNullable<ReturnType<typeof runtimeInstallGuide>>
  mode: 'install' | 'login'
  busy: boolean
  checking: boolean
  feedback: ReactNode
  onCheck(): void
}): React.JSX.Element {
  const loginHint = guide.connectModel === 'pi'
    ? uiAttribute('在外部 Pi 里输入 /login，登录账号或填入 API 密钥。')
    : guide.connectModel === 'dsh'
      ? uiAttribute('在打开的 DSH 网页里选好模型，填入对应服务的 API 密钥。')
      : guide.connectModel ? uiAttribute('输入 /connect 连接模型。') : uiAttribute('按提示登录账号。')
  return <div id={id} className="runtime-install-guide" role="region" aria-label={uiAttribute("{0} {1}指南", String(label), String(mode === 'install' ? uiAttribute("安装") : uiAttribute("登录")))}>
    {mode === 'install' && guide.command ? <>
      <div className="runtime-guide-step">
        <span className="runtime-guide-number" aria-hidden="true">1</span>
        <div>
          <div className="runtime-guide-heading"><h3><UiText zh={"在终端粘贴并运行"} /></h3><GuideLink href={guide.docs}><UiText zh={"官方文档"} /></GuideLink></div>
          {guide.connectModel === 'pi' && <p><UiText zh="只在需要外部 Pi 时安装。请先准备 Node.js 22.19 或更高版本，LOOM 自带的 Pi 不用另装。" /></p>}
          {guide.connectModel === 'dsh' && <p><UiText zh="请先安装 Node.js 和 npm。LOOM 支持 DSH 0.2.0-rc.2 及以上版本。" /></p>}
          {guide.command.startsWith('npm ') && !guide.connectModel && <p><UiText zh="需先安装 Node.js 和 npm" /></p>}
          <Command command={guide.command} label={uiAttribute("{0} 安装命令", String(label))} />
          {guide.alternatives?.length ? <details className="runtime-guide-alternatives">
            <summary><UiText zh={"其他安装方式"} /><DialogControlIcon name="chevron" /></summary>
            {guide.alternatives.map(method => <div className="runtime-guide-alternative" key={method.name}>
              <div className="runtime-guide-heading"><span>{method.name}</span><GuideLink href={method.prerequisiteUrl}>{uiAttribute(method.prerequisite)}</GuideLink></div>
              <Command command={method.command} label={uiAttribute("{0} {1} 安装命令", String(label), String(method.name))} />
            </div>)}
          </details> : null}
        </div>
      </div>
      <div className="runtime-guide-step">
        <span className="runtime-guide-number" aria-hidden="true">2</span>
        <div className="runtime-guide-login"><h3>{guide.connectModel ? uiAttribute("启动并连接模型") : uiAttribute("启动并登录")}</h3>
          {guide.launch && <Command command={guide.launch} label={uiAttribute("{0} 启动命令", String(label))} />}
          <p>{loginHint}</p>
        </div>
      </div>
    </> : <div className="runtime-guide-download">
      <div><h3>{mode === 'login' ? uiAttribute("已安装，完成登录后继续") : guide.desktop ? uiAttribute("下载并安装应用") : uiAttribute("按照官方说明安装")}</h3>
        <p>{mode === 'login' ? guide.launch ? loginHint : uiAttribute('请按官方说明登录，或检查模型的 API 密钥。') : guide.desktop ? uiAttribute('选择适合你电脑的版本，安装后打开应用并登录。') : uiAttribute('请在运行引擎的电脑上安装，然后登录账号或连接模型。')}</p>
        {mode === 'login' && guide.launch && <Command command={guide.launch} label={uiAttribute("{0} 启动命令", String(label))} />}
      </div>
      <GuideLink href={guide.docs}>{mode === 'login' ? uiAttribute("登录帮助") : guide.desktop ? uiAttribute("前往官网下载") : uiAttribute("查看官方说明")}</GuideLink>
    </div>}
    {feedback}
    <div className="runtime-guide-footer"><p><UiText zh={"完成后，回到这里检测。"} /></p>
      <button type="button" className="primary-button" aria-disabled={busy} aria-busy={checking} onClick={() => { if (!busy) onCheck() }}>
        {checking ? uiAttribute("正在检测…") : mode === 'login' ? uiAttribute("我已登录，重新检测") : uiAttribute("我已安装，重新检测")}
      </button>
    </div>
  </div>
}
