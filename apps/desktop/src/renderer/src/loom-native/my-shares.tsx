// 「我的分享」（线 S·S2）：账户设置里的 Web 专属块，端口存在才渲染（与 AuthAccountSection、
// AdminConsole 同一挂载约定，SettingsPage 的 account 分支装配）。
// 只列自己的分享、随时停止；服务端只存 token 哈希，所以这里没有「再次复制」，
// 停止失败就重读真实状态，不把未知当成功。
import { useEffect, useState } from 'react'
import { uiAttribute, useUiText } from '../interface-language'
import { formatShareTime, shareStatus, type ShareRow, type SharesApi } from '../../../../../web/src/shares-client'
import './shares.css'

const KIND_LABELS: Record<ShareRow['kind'], string> = {
  artifact: '成果分享',
  copy: '副本分享',
  page: '网页分享',
}

function shareStatusLabel(status: 'active' | 'expired' | 'revoked'): string {
  return status === 'active' ? uiAttribute('分享中')
    : status === 'expired' ? uiAttribute('已过期')
      : uiAttribute('已停止')
}

export function MySharesSection({ port }: { port: SharesApi }): React.JSX.Element {
  const t = useUiText()
  const [rows, setRows] = useState<ShareRow[] | null>(null)
  const [error, setError] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [unconfirmedId, setUnconfirmedId] = useState<string | null>(null)
  const [epoch, setEpoch] = useState(0)
  useEffect(() => {
    let live = true
    setError(false); setRows(null)
    void port.list()
      .then(next => {
        if (!live) return
        setRows(next)
        setUnconfirmedId(id => next.some(row => row.id === id && shareStatus(row, Date.now()) === 'active') ? id : null)
      })
      .catch(() => { if (live) setError(true) })
    return () => { live = false }
  }, [port, epoch])

  const stop = async (row: ShareRow): Promise<void> => {
    if (busyId !== null) return
    setBusyId(row.id); setUnconfirmedId(null)
    try {
      await port.revoke(row.id)
    } catch {
      // 停止请求失败不代表什么都没发生：重读列表，以读回的状态为准。
      setUnconfirmedId(row.id)
    } finally {
      setRows(null); setBusyId(null)
      setEpoch(value => value + 1)
    }
  }

  return <section className="ln-my-shares" data-testid="my-shares" aria-label={t('我的分享')}>
    <div className="ln-share-row-head">
      <strong>{t('我的分享')}</strong>
      <button type="button" className="ln-action" disabled={busyId !== null || (rows === null && !error)} onClick={() => setEpoch(value => value + 1)}>{t('刷新')}</button>
    </div>
    {rows !== null && rows.length > 0 && <p className="ln-share-hint">{t('链接请在创建分享的弹窗中复制；这里可以查看或停止分享。')}</p>}
    {error && unconfirmedId !== null && <p className="ln-share-hint" role="alert">{t('停止结果还没确认，请重新检查。')}</p>}
    {error && <p className="ln-share-hint" role="alert">{t('分享列表读取失败，请重试。')}</p>}
    {rows !== null && rows.length === 0 && <p className="ln-share-hint">{t('还没有分享过任何内容。')}</p>}
    {rows === null && !error && <p className="ln-share-hint" role="status">{t('加载中')}</p>}
    {rows !== null && rows.map(row => {
      const status = shareStatus(row, Date.now())
      return <div className="ln-share-row" key={row.id} data-testid="my-share-row" data-state={status}>
        <div className="ln-share-row-head">
          <strong title={row.title}>{row.title === '' ? t('未命名内容') : row.title}</strong>
          <span className="ln-share-kind">{t(KIND_LABELS[row.kind])}</span>
          <span className="ln-share-badge" data-state={status}>{shareStatusLabel(status)}</span>
        </div>
        <div className="ln-share-row-meta">
          {row.createdAt !== '' && <span>{t('创建于 {0}', formatShareTime(row.createdAt))}</span>}
          <span>{row.expiresAt === null ? t('永不过期') : t('到期时间 {0}', formatShareTime(row.expiresAt))}</span>
          {typeof row.fileCount === 'number' && row.fileCount > 0 && <span>{t('{0} 个文件', String(row.fileCount))}</span>}
        </div>
        {unconfirmedId === row.id && status === 'active' && <p className="ln-share-hint" role="alert">{t('这个分享仍然有效，请重试停止。')}</p>}
        {status === 'active' && <div className="ln-share-row-actions">
          <button type="button" className="ln-action" disabled={busyId !== null}
            aria-busy={busyId === row.id}
            onClick={() => { void stop(row) }}>{busyId === row.id ? t('正在停止…') : t('停止分享')}</button>
        </div>}
      </div>
    })}
  </section>
}
