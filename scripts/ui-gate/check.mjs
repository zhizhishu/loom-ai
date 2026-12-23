import {readdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {inspect} from './rules.mjs'

const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,'../..')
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
export function differences(now,baseline){
  const added=[],stale=[]
  const id=x=>x.replace(/:\d+ \| /,' | ')
  for(const rule of Object.keys(now)){
    const a=new Map(now[rule].map(x=>[id(x),x])),b=new Map((baseline[rule]??[]).map(x=>[id(x),x]))
    for(const [k,line] of a)if(!b.has(k))added.push(rule+' '+line)
    for(const [k,line] of b)if(!a.has(k))stale.push(rule+' '+line)
  }
  return {added,stale}
}
function main(args){
  const found=inspect(sources(),JSON.parse(readFileSync(buttonFile,'utf8')))
  const now=Object.fromEntries(Object.entries(found).map(([r,arr])=>[r,arr.map(x=>x.file+':'+x.line+' | '+x.issue)]))
  const baseline=existsSync(baselineFile)?JSON.parse(readFileSync(baselineFile,'utf8')):null
  const delta=differences(now,baseline??{})
  const writing=args.includes('--write-baseline')
  const fail=writing?Boolean(baseline&&delta.added.length):!baseline||Boolean(delta.added.length||delta.stale.length)
  if(writing&&!fail){
    const body=Object.entries(now).map(([key,rows])=>'  "'+key+'": ['+(rows.length?'\n'+rows.map(v=>'    '+JSON.stringify(v)).join(',\n')+'\n  ':'')+']').join(',\n')
    writeFileSync(baselineFile,'{\n'+body+'\n}\n')
  }
  if(args.includes('--json'))console.log(JSON.stringify({findings:now,...delta,ok:!fail}))
  else{
    const count=Object.entries(now).map(([r,rows])=>r+'='+rows.length).join(' ')
    console.log('UI gate: '+count)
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
