import {readdirSync,readFileSync,writeFileSync,existsSync,mkdirSync} from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {inspect} from './rules.mjs'

const here=path.dirname(fileURLToPath(import.meta.url)),root=process.cwd()
const baselineFile=path.join(here,'baseline.json')
const buttonFile=path.join(here,'text-buttons.json')
function sources(){
  const files=new Map(), dirs=['apps/desktop/src','apps/web/src','packages','scripts']
  for(const dir of dirs){
    for(const e of readdirSync(path.join(root,dir),{withFileTypes:true})){
      const f=dir+'/'+e.name
      if(e.isDirectory()&&!['node_modules','dist','out','coverage','fixtures','ui-gate','.git','_artifacts'].includes(e.name)){dirs.push(f);continue}
      if(!e.isFile()||!/\.(?:css|[cm]?[jt]sx?)$/.test(f))continue
      if(!/^(?:apps\/(?:desktop\/src\/renderer\/src|web\/src)\/|packages\/[^/]+\/src\/)/.test(f)&&!/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f))continue
      files.set(f,readFileSync(path.join(root,f),'utf8'))
    }
  }
  return files
}
function grouped(rows){
  const map=new Map()
  for(const row of rows){
    const key=JSON.stringify([row.file,row.subject])
    if(!map.has(key))map.set(key,{row,count:0})
    map.get(key).count++
  }
  return map
}
export function budget(found){
  return Object.fromEntries(Object.entries(found).map(([r,rows])=>[r,[...grouped(rows).values()].map(({row,count})=>[row.file,row.subject,count])]))
}
const location=row=>row.file+':'+row.line+' | '+row.issue
export function differences(found,baseline){
  const added=[],stale=[]
  for(const [rule,rows] of Object.entries(found)){
    const current=grouped(rows)
    const before=new Map((baseline[rule]??[]).map(([file,subject,n])=>[JSON.stringify([file,subject]),n]))
    for(const [key,{row,count}] of current){
      const n=before.get(key)??0
      if(count>n)added.push(rule+' '+location(row)+' ['+n+' -> '+count+']')
    }
    for(const [key,n] of before){
      const seen=current.get(key),count=seen?.count??0
      if(count<n)stale.push(rule+' '+(seen?location(seen.row):JSON.parse(key).join(' | '))+' ['+n+' -> '+count+']')
    }
  }
  return {added,stale}
}
function main(args){
  const writing=args.includes('--write-baseline')
  if(writing&&path.resolve(root)!==path.resolve(here,'../..'))throw Error('Only inspect other worktrees; write the baseline from this checkout.')
  const dead={}
  const found=inspect(sources(),JSON.parse(readFileSync(buttonFile,'utf8')),undefined,dead)
  if(args.includes('--dead-report')){
    if(path.resolve(root)!==path.resolve(here,'../..'))throw Error('Write the report only in this checkout.')
    const dest=path.join(root,'_artifacts/ui-gate')
    mkdirSync(dest,{recursive:true})
    writeFileSync(path.join(dest,'dead-rules.json'),JSON.stringify(dead,null,2)+'\n')
    for(const f of dead.files){
      console.log(f.file+' '+f.deadLines+'/'+f.totalLines+' whole physical lines ('+f.percent+'%); '+f.rules.length+' dead rules, '+f.mixed.length+' mixed')
      for(const r of f.rules)console.log('  '+f.file+':'+r.line+'-'+r.endLine+' | '+r.selector)
      for(const r of f.mixed)console.log('  '+f.file+':'+r.line+' | arm only: '+r.deadSelectors.map(a=>a.selector).join(', '))
    }
    return
  }
  const baseline=existsSync(baselineFile)?JSON.parse(readFileSync(baselineFile,'utf8')):null
  const delta=differences(found,baseline??{})
  const fail=writing?Boolean(baseline&&delta.added.length):!baseline||Boolean(delta.added.length||delta.stale.length)
  if(writing&&!fail){
    const body=Object.entries(budget(found)).map(([key,rows])=>'  "'+key+'": ['+(rows.length?'\n'+rows.map(v=>'    '+JSON.stringify(v)).join(',\n')+'\n  ':'')+']').join(',\n')
    writeFileSync(baselineFile,'{\n'+body+'\n}\n')
  }
  const now=Object.fromEntries(Object.entries(found).map(([r,arr])=>[r,arr.map(location)]))
  if(args.includes('--json'))console.log(JSON.stringify({findings:now,...delta,ok:!fail}))
  else{
    const count=Object.entries(now).map(([r,rows])=>r+'='+rows.length).join(' ')
    console.log('UI gate (occurrences): '+count)
    if(args.includes('--all'))for(const [rule,rows] of Object.entries(now))for(const row of rows)console.log(rule+' '+row)
    if(fail){
      for(const v of delta.added)console.error('NEW '+v)
      for(const v of delta.stale)console.error('REMOVE FROM BASELINE '+v)
      if(writing&&delta.added.length)console.error('Refusing to increase the baseline.')
    }else console.log(writing?'Wrote baseline.':'No new or stale violations.')
  }
  process.exitCode=fail?1:0
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main(process.argv.slice(2))
