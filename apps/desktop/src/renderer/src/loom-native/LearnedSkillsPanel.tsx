// 无参考，按用户定（学到只读空态）
import { useEffect, useRef, useState } from 'react'
import './runtime-settings.css'
import { useUiText } from '../interface-language'
import type { SkillView } from '@contracts'
import type { BusinessEnvironment } from '../business-environment'
import { learnedBadges, learnedSkills } from './learned-skills'
import { setSkillMetadata } from './capability-service'
import { FormMessage } from './Controls'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from './EmptyState'
import { Icon } from './icons'

export function LearnedSkillsPanel({ environment, agentId }: { environment: BusinessEnvironment; agentId: string }) {
  const t = useUiText()
  const [loading,setLoading] = useState(false)
  const [retry,setRetry] = useState(0)
  const [skills,setSkills] = useState<SkillView[]>([])
  const [filter,setFilter] = useState('active')
  const [error,setError] = useState('')
  const [busy,setBusy] = useState(false)
  const epoch = useRef(0)
  useEffect(() => {
    const current = ++epoch.current
    setSkills([]); setError(''); setLoading(true); setBusy(false)
    void environment.client.request<SkillView[]>('skills.list',{}).then(rows => {
      if (current === epoch.current) setSkills(rows)
    }).catch(cause => { if (current === epoch.current) setError(String(cause)) }).finally(() => { if (current === epoch.current) setLoading(false) })
    return () => { epoch.current++ }
  },[environment.client,agentId,retry])
  const patch = async (skill: SkillView, value: Parameters<typeof setSkillMetadata>[3]) => {
    if (busy || loading || error || !skill.learned) return
    const current = epoch.current
    setBusy(true); setError('')
    let applied = false
    try {
      await setSkillMetadata(environment.client,skill.id,skill.version,value)
      applied = true
      const rows = await environment.client.request<SkillView[]>('skills.list',{})
      if (current === epoch.current) setSkills(rows)
    } catch (cause) { if (current === epoch.current) setError(applied ? t('更改已提交，但技能列表未刷新。请重新读取。') : String(cause)) }
    finally { if (current === epoch.current) setBusy(false) }
  }
  const rows = learnedSkills(skills,agentId,filter)
  return <section className="ln-learned-skills" aria-label="学到的技能">
    <p>只展示这个助手自己学到的技能，不把导入技能当成习得成果。</p>
    <p>助手可把可复用流程提交为待复审技能；自动提炼和高级学习策略暂不可用。</p>
    <label><input type="checkbox" disabled/>空闲时自动提炼技能</label>
    <details><summary>高级学习策略</summary><p>自动提炼、自动标记待复审、自动归档将在后续学习管线开放。</p></details>
    <nav aria-label="习得技能筛选">{[['active','已启用'],['stale','待复审'],['all','本 Bot 习得'],['archived', '已归档 ('+learnedSkills(skills,agentId,'archived').length+')']].map(([value,label]) =>
      <button type="button" className="ln-action" key={value} aria-pressed={filter===value} onClick={()=>setFilter(value)}>{label}</button>)}</nav>
    {loading && <p role="status">{t('正在读取…')}</p>}
    {busy && <p role="status">{t('正在保存…')}</p>}
    {error && <><FormMessage error>{error}</FormMessage><button type="button" className="ln-action" disabled={busy || loading} onClick={() => setRetry(value => value + 1)}>{t('重新读取')}</button></>}
    {!loading && !error && !rows.length && <Empty><EmptyHeader><EmptyMedia variant="icon"><Icon name="bulb" size={18}/></EmptyMedia><EmptyTitle>{learnedSkills(skills,agentId,'all').length ? t('此筛选下没有技能') : t('还没有学到技能')}</EmptyTitle><EmptyDescription>{learnedSkills(skills,agentId,'all').length ? t('试试其他筛选。') : t('这个助手完成可复用成果后，习得技能会出现在这里。')}</EmptyDescription></EmptyHeader></Empty>}
    {rows.map(skill => <article key={skill.id}><h4>{skill.name}</h4><p>{learnedBadges(skill).join(' · ')}</p>
      <button type="button" className="ln-action" disabled={busy || loading || !!error} onClick={()=>void patch(skill,{pinned:!skill.learned?.pinned})}>{skill.learned?.pinned?'取消置顶':'置顶'}</button>
      <button type="button" className="ln-action" disabled={busy || loading || !!error} onClick={()=>void patch(skill,{locked:!skill.learned?.locked})}>{skill.learned?.locked?'解锁':'锁定'}</button>
      {skill.learned?.state==='stale' && <button type="button" className="ln-action" disabled={busy || loading || !!error} onClick={()=>void patch(skill,{learnedState:'active'})}>标记已复审</button>}
      <button type="button" className="ln-action" disabled={busy || loading || !!error} onClick={()=>void patch(skill,{learnedState:skill.learned?.state==='archived'?'active':'archived'})}>{skill.learned?.state==='archived'?'恢复':'归档'}</button>
    </article>)}
  </section>
}
