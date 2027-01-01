import {useCallback,useEffect,useMemo,useRef,useState} from 'react'
import { uiAttribute } from '../interface-language'
import type {BusinessEnvironment} from '../business-environment'
import type {NavigationSnapshot,NavigationPreferencesSnapshot,WorkspaceSelection} from '@contracts'
import {SurfaceDialog,FormMessage} from './Controls'
import {Empty,EmptyHeader,EmptyMedia,EmptyTitle} from './EmptyState'
import {Icon} from './icons'
import {readWorkspaceDefault,writeWorkspaceDefault,validateWorkspaceDefault} from './workspace-defaults'

type Entry = WorkspaceSelection & { key:string; threads:number }
/** User-facing saved project manager. It only registers validated locations,
 * never claims registration grants cross-root filesystem access to a Run. */
export function WorkspaceManager({open=true,embedded=false,environment,theme,onClose,onStart}:{
  open?:boolean; embedded?:boolean; environment:BusinessEnvironment;theme:'day'|'night';
  onClose():void;onStart(value:WorkspaceSelection):void
}){
  const [pref,setPref]=useState<NavigationPreferencesSnapshot|null>(null)
  const [navigation,setNavigation]=useState<NavigationSnapshot|null>(null)
  const [defaultRoot,setDefaultRoot]=useState<WorkspaceSelection|null>(null)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [message,setMessage]=useState('')
  const generation=useRef(0)
  const preferenceApi=environment.preferences.navigationPreferences
  const validate=useCallback((choice:WorkspaceSelection)=>validateWorkspaceDefault(
    <T,>(method:'workspaces.validate',params:{path:string})=>environment.client.request<T>(method,params),choice
  ),[environment.client])
  const refresh=useCallback(async(ticket:number)=>{
    const [prefs,nav]=await Promise.all([
      preferenceApi.get(),
      environment.client.request<NavigationSnapshot>('navigation.snapshot',{})
    ])
    if(ticket!==generation.current)return
    setPref(prefs);setNavigation(nav)
  },[preferenceApi,environment.client])
  useEffect(()=>{
    if(!open)return
    const ticket=++generation.current
    setBusy(false);setError('');setMessage('')
    setDefaultRoot(readWorkspaceDefault(localStorage))
    void refresh(ticket).catch(e=>{if(ticket===generation.current)setError(e instanceof Error?e.message:uiAttribute('无法读取工作区'))})
    return()=>{generation.current++}
  },[open,refresh])
  const entries=useMemo(()=>{
    const paths=new Set<string>(pref?.registeredProjects??[])
    for(const value of navigation?.projects??[]) paths.add(value.projectPath)
    return [...paths].filter(Boolean).slice(0,64).map(projectPath=>{
      const group=navigation?.projects.find(x=>x.projectPath===projectPath)
      const name=group?.name||projectPath.split(/[\\/]/).filter(Boolean).pop()||projectPath
      return {name,projectPath,key:'directory:'+projectPath,threads:group?.recentThreads?.length??0}
    })
  },[pref,navigation])
  const apply=async(operation:()=>Promise<void>)=>{
    if(busy)return
    const ticket=generation.current
    setBusy(true);setError('');setMessage('')
    try{await operation();if(ticket===generation.current)await refresh(ticket)}
    catch(e){if(ticket===generation.current)setError(e instanceof Error?e.message:uiAttribute('工作目录操作失败'))}
    finally{if(ticket===generation.current)setBusy(false)}
  }
  const add=()=>void apply(async()=>{
    const selected=await environment.selectWorkspaceDirectory()
    if(!selected)return
    const checked=await validate(selected)
    await preferenceApi.registerProjects([checked.projectPath])
    setMessage(uiAttribute('已添加目录'))
  })
  const setDefault=(entry:Entry)=>void apply(async()=>{
    const checked=await validate(entry)
    writeWorkspaceDefault(localStorage,checked)
    setDefaultRoot(checked)
    setMessage(uiAttribute('已设为默认目录'))
  })
  const clearDefault=()=>void apply(async()=>{
    writeWorkspaceDefault(localStorage,null)
    setDefaultRoot(null)
    setMessage(uiAttribute('已恢复默认目录'))
  })
  const start=(entry:Entry)=>void apply(async()=>{
    const checked=await validate(entry)
    onStart(checked)
    if(!embedded)onClose()
  })
  const forget=(entry:Entry)=>void apply(async()=>{
    if(entry.threads>0)throw Error(uiAttribute('目录中仍有对话，暂时无法移除。'))
    await preferenceApi.removeProject(entry.key,[])
    if(defaultRoot?.projectPath===entry.projectPath){writeWorkspaceDefault(localStorage,null);setDefaultRoot(null)}
    setMessage(uiAttribute('已取消收藏'))
  })
  const content=<div className="ln-room-content ln-workspace-manager">
      <p className="ln-native-help">{uiAttribute('新任务默认在这里开始，访问其他目录仍需授权。')}</p>
      <div className="ln-panel-title">
        <h3>{uiAttribute('默认运行目录')}</h3>
        <button className="ln-action is-primary" type="button" disabled={busy} onClick={add}><Icon name="plus" size={14}/>{uiAttribute('添加目录')}</button>
      </div>
      <div className="ln-workspace-choice">
        <Icon name="files" size={23}/>
        <span><strong>{defaultRoot?.name || uiAttribute('快速对话目录')}</strong>{defaultRoot && <small>{defaultRoot.projectPath}</small>}</span>
        {defaultRoot && <button className="ln-action" type="button" disabled={busy} onClick={clearDefault}>{uiAttribute('取消默认')}</button>}
      </div>
      {error&&<FormMessage error>{error}</FormMessage>}
      {message&&<FormMessage>{message}</FormMessage>}
      <div className="ln-panel-title"><h3>{uiAttribute('已添加的目录')}</h3><small>{uiAttribute("{0} 个目录", entries.length)}</small></div>
      <div className="ln-workspace-registered" aria-label={uiAttribute('已添加的目录')}>
        {entries.map(entry=><div className="ln-workspace-registered-row" key={entry.projectPath}>
          <Icon name="files" size={18}/>
          <div><strong>{entry.name}{defaultRoot?.projectPath === entry.projectPath && <> · {uiAttribute('默认')}</>}</strong><small title={entry.projectPath}>{entry.projectPath}</small></div>
          <button type="button" className="ln-action" disabled={busy} onClick={()=>setDefault(entry)} aria-label={uiAttribute('设为默认目录：{0}', entry.name)}>{uiAttribute('设默认')}</button>
          <button type="button" className="ln-action is-primary" disabled={busy} onClick={()=>start(entry)} aria-label={uiAttribute('在目录新建工作：{0}', entry.name)}>{uiAttribute('新建工作')}</button>
          {entry.threads===0&&<button type="button" className="ln-action is-danger" disabled={busy} onClick={()=>forget(entry)} aria-label={uiAttribute('取消收藏目录：{0}', entry.name)}>{uiAttribute('移除')}</button>}
        </div>)}
        {!entries.length&&<Empty className="ln-empty--inline"><EmptyHeader><EmptyMedia variant="icon"><Icon name="files" size={18}/></EmptyMedia><EmptyTitle>{uiAttribute('还没有添加目录')}</EmptyTitle></EmptyHeader></Empty>}
      </div>
      <p className="ln-native-help">{uiAttribute('移除只取消收藏，不删除本机文件。')}</p>
      {!embedded&&<footer className="ln-form-actions"><button className="ln-action" type="button" disabled={busy} onClick={onClose}>{uiAttribute('关闭')}</button></footer>}
    </div>
  if(embedded)return <section aria-label={uiAttribute('工作目录')}>{content}</section>
  return <SurfaceDialog open={open} title={uiAttribute('工作目录')} theme={theme} onClose={()=>{if(!busy)onClose()}} className="ln-room-dialog ln-settings-dialog">
    {content}
  </SurfaceDialog>
}
