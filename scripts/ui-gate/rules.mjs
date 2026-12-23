import path from 'node:path'
import {parseCss,classesIn,selectorKey} from './css.mjs'
import {collectDeadRules} from './dead-rules.mjs'
import {parseModule} from './module.mjs'

export const entries={web:'apps/web/src/main.tsx',desktop:'apps/desktop/src/renderer/src/main.tsx'}
const props={
  position:'static relative absolute sticky fixed -webkit-sticky',
  overflow:'visible hidden clip scroll auto overlay',
  'white-space':'normal pre nowrap pre-wrap pre-line break-spaces',
  display:'none contents block inline run-in flow flow-root table flex grid ruby math list-item inline-block inline-table inline-flex inline-grid table-row-group table-header-group table-footer-group table-row table-cell table-column-group table-column table-caption ruby-base ruby-text ruby-base-container ruby-text-container -webkit-box -webkit-inline-box -ms-flexbox -ms-inline-flexbox -ms-grid -ms-inline-grid'
}
const inSet=(w,allowed)=>allowed.split(' ').includes(w)
function valid(prop,raw){
  const value=raw.trim().toLowerCase(), words=value.split(/\s+/)
  if(!Object.hasOwn(props,prop)||/\b(?:var|env|attr|if)\(/.test(value)||inSet(value,'inherit initial unset revert revert-layer revert-rule'))return true
  if(inSet(value,props[prop]))return true
  if(prop==='white-space'&&value==='none')return false
  const fromGroups=groups=>words.length<=groups.length&&words.every(w=>groups.some(g=>inSet(w,g)))&&groups.every(g=>words.filter(w=>inSet(w,g)).length<=1)
  if(prop==='overflow')return words.length===2&&words.every(w=>inSet(w,props.overflow))
  if(prop==='white-space')return fromGroups(['collapse preserve preserve-breaks preserve-spaces break-spaces discard','wrap nowrap','none discard-before discard-after discard-inner'])||
    (words.every(w=>inSet(w,'collapse preserve preserve-breaks preserve-spaces break-spaces discard wrap nowrap discard-before discard-after discard-inner'))&&new Set(words).size===words.length&&words.filter(w=>inSet(w,'collapse preserve preserve-breaks preserve-spaces break-spaces discard')).length<=1&&words.filter(w=>inSet(w,'wrap nowrap')).length<=1)
  if(prop==='display')return fromGroups(['block inline run-in',words.includes('list-item')?'flow flow-root':'flow flow-root table flex grid ruby math','list-item'])
  return false
}
function resolve(file,spec,files) {
  if(spec.includes('?'))return // inline/URL imports are not installed stylesheets
  if(spec==='@contracts')return files.has('packages/contracts/src/index.ts')?'packages/contracts/src/index.ts':undefined
  if(!spec.startsWith('.'))return
  const base=path.posix.join(path.posix.dirname(file),spec)
  for(const suffix of ['','.tsx','.ts','.jsx','.js','.mjs','/index.tsx','/index.ts','/index.jsx','/index.js'])if(files.has(base+suffix))return base+suffix
}
const tests=/\.(?:test|spec)\.[cm]?[jt]sx?$/
// Layers determine precedence, not whether a rule applies at this viewport.
const conditions = ctx => ctx.filter(at => !/^@layer(?:\s|$)/i.test(at))
export function inspect(files,buttons,entry=entries,deadReport) {
  const findings=Object.fromEntries(Array.from({length:10},(_,i)=>['R'+(i+1),[]]))
  const report=(r,file,line,subject,issue)=>findings['R'+r].push({file,line,subject,issue})
  const css=new Map(), defs=new Map(), nodes=new Map(), reads=[]
  const insert=(map,key,value)=>{if(!map.has(key))map.set(key,new Set());map.get(key).add(value)}
  for(const [file,source] of [...files].sort(([a],[b])=>cmp(a,b))){
    if(file.endsWith('.css')){
      const c=parseCss(source);css.set(file,c)
      nodes.set(file,{eager:c.imports.map(s=>resolve(file,s.startsWith('.')?s:'./'+s,files)).filter(Boolean),lazy:[]})
      for(const r of c.rules)for(const sel of r.selectors)for(const name of classesIn(sel))insert(defs,name,file)
    }else{
      if(tests.test(file)&&!source.includes('readFileSync'))continue
      const n=parseModule(file,source)
      // State modifiers are not standalone style owners. Keep every base class on the same element.
      for(const name of n.uses.keys())if(name.startsWith('is-')||name.startsWith('has-'))n.uses.delete(name)
      if(tests.test(file)){for(const rx of n.reads)reads.push({file,...rx});continue}
      nodes.set(file,{...n,eager:n.eager.map(s=>resolve(file,s,files)).filter(Boolean),lazy:n.lazy.map(s=>resolve(file,s,files)).filter(Boolean)})
    }
  }
  const close=(start,all=false)=>{
    const seen=new Set(),todo=[start]
    while(todo.length){const k=todo.pop();if(seen.has(k))continue;seen.add(k)
      const n=nodes.get(k);if(n)todo.push(...n.eager,...(all?n.lazy:[]))
    }return seen
  }
  const live=new Set()
  for(const [platform,root] of Object.entries(entry)){
    if(!nodes.has(root))throw Error('Missing UI entry: '+root)
    const whole=close(root,true), roots=new Set([root]), owners=new Map(), parents=new Map()
    const own=new Map(), guaranteed=new Map(), available=new Set([...whole].filter(f=>css.has(f)))
    for(const f of whole){
      live.add(f)
      for(const dest of nodes.get(f)?.lazy??[])roots.add(dest)
    }
    for(const r of roots){
      const chunk=close(r)
      own.set(r,new Set([...chunk].filter(f=>css.has(f))))
      guaranteed.set(r,r===root?own.get(r):new Set(available))
      for(const f of chunk){
        insert(owners,f,r)
        for(const dest of nodes.get(f)?.lazy??[])insert(parents,dest,r)
      }
    }
    // Descend from all reachable CSS: a lazy cycle may inherit CSS from its first real caller.
    // The platform entry starts cold, even if a later chunk imports it again.
    let changed
    do {
      changed=false
      for(const r of roots)if(r!==root){
        for(const sheet of guaranteed.get(r)){
          if(!own.get(r).has(sheet)&&[...parents.get(r)].some(p=>!guaranteed.get(p).has(sheet))){
            guaranteed.get(r).delete(sheet);changed=true
          }
        }
      }
    }while(changed)
    for(const f of whole){
      const uses=nodes.get(f)?.uses
      if(!uses?.size)continue
      const chunks=[...owners.get(f)]
      for(const [name,locations] of uses)for(const line of locations){
        const options=[...(defs.get(name)??[])]
        if(!options.some(c=>chunks.every(r=>guaranteed.get(r).has(c))))report(1,f,line,platform+' .'+name,platform+': .'+name+' absent from guaranteed chunk CSS')
        if(platform==='web'&&!options.some(c=>whole.has(c)))report(9,f,line,'.'+name,'web never loads .'+name)
      }
    }
  }
  const dead=collectDeadRules(files,css,nodes,live)
  if(deadReport)Object.assign(deadReport,dead)
  for(const f of dead.files)for(const r of [...f.rules,...f.mixed])for(const arm of r.deadSelectors){
    report(10,f.file,r.line,[...conditions(r.context),arm.selector].join(' | '),arm.selector+' | unproduced: '+arm.missing.join(', '))
  }
  for(const [f,n] of nodes)for(const [name,locations] of n.uses??[])for(const line of locations)if(name.startsWith('ln-')&&!defs.has(name))report(2,f,line,'.'+name,'no CSS selector for .'+name)
  for(const [file,c] of css)if(!live.has(file))report(6,file,1,'stylesheet','stylesheet unreachable from UI entries')
  for(const {file,line,target} of reads)if(!live.has(target))report(7,file,line,target,'test reads unreachable CSS: '+target)

  const bodies=new Map(),same=new Map(),base=new Map()
  for(const [file,c] of css){
    const effective=new Map()
    for(const {selectors,ctx,line,decls} of c.rules){
      for(const d of decls){
        if(d.important)report(3,file,d.line,'!important','!important: '+d.property)
        if(!valid(d.property,d.value))report(8,file,d.line,[...ctx,selectors.join(','),d.property].join(' | '),selectors.join(',')+' | '+d.property+': '+d.value)
      }
      for(const sel of selectors){
        if(/^\.-?[_a-zA-Z][\w-]*$/.test(sel)){
          if(!bodies.has(sel))bodies.set(sel,new Map())
          if(!bodies.get(sel).has(file))bodies.get(sel).set(file,line)
        }
        for(const d of decls){
          const k=JSON.stringify([ctx,sel,d.property]),prev=effective.get(k)
          if(!prev?.important||d.important)effective.set(k,d)
        }
        if(!conditions(ctx).length&&buttons.includes(sel)){
          if(!base.has(sel))base.set(sel,new Map())
          const byFile=base.get(sel)
          if(!byFile.has(file))byFile.set(file,{line,values:new Map()})
          const v=byFile.get(file).values
          for(const d of decls){
            if(!v.get(d.property)?.important||d.important)v.set(d.property,d)
            if(d.property==='flex'&&(!v.get('flex-shrink')?.important||d.important)){
              const bits=d.value.split(/\s+/)
              const shrink=d.value==='none'?'0':bits[1]&&/^[\d.]+$/.test(bits[1])?bits[1]:'1'
              v.set('flex-shrink',{...d,value:shrink})
            }
          }
        }
      }
    }
    for(const [k,v] of effective){if(!same.has(k))same.set(k,[]);same.get(k).push({file,...v})}
  }
  for(const sel of buttons.map(selectorKey)){
    const rules=base.get(sel)
    if(!rules){report(4,'scripts/ui-gate/text-buttons.json',buttons.indexOf(sel)+2,sel+' | base',sel+' missing base rule');continue}
    // Allow a base to be split in one sheet. Competing definitions in separate sheets are R5 debt.
    for(const [property,value] of [['white-space','nowrap'],['flex-shrink','0']]){
      const claims=[...rules].filter(([,r])=>r.values.has(property))
      if(!claims.length){const [f,r]=rules.entries().next().value;report(4,f,r.line,sel+' | '+property,sel+' missing '+property+':'+value)}
      for(const [f,r] of claims){const d=r.values.get(property);if(d.value!==value)report(4,f,d.line,sel+' | '+property,sel+' needs '+property+':'+value)}
    }
  }
  for(const [sel,by] of bodies){
    const list=[...by].sort(([a],[b])=>cmp(a,b))
    for(let j=1;j<list.length;j++)for(let i=0;i<j;i++)report(5,list[j][0],list[j][1],sel+' | base | '+list[i][0],sel+' base also in '+list[i][0])
  }
  for(const [key,all] of same){
    const [ctx,sel,prop]=JSON.parse(key)
    all.sort((a,b)=>cmp(a.file,b.file))
    for(let j=1;j<all.length;j++)for(let i=0;i<j;i++){
      const a=all[i],b=all[j]
      if(a.value===b.value)continue
      report(5,b.file,b.line,[...conditions(ctx),sel,prop,a.file].join(' | '),[...ctx,sel,prop].join(' | ')+': '+b.value+' differs from '+a.file+' ('+a.value+')')
    }
  }
  return Object.fromEntries(Object.entries(findings).map(([r,m])=>[r,m.sort((a,b)=>cmp(a.file,b.file)||cmp(a.subject,b.subject)||a.line-b.line)]))
}
const cmp=(a,b)=>a<b?-1:a>b?1:0
