import {classesIn} from './css.mjs'

// A negated class is not required. :is/:where/:has can still match if any arm can match.
function missing(selector,possible) {
  if(selector.includes('\\'))return []
  const clean=selector.replace(/\[(?:\\.|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\]])*\]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,' ')
  const absent=new Set()
  function required(s) {
    const fn=/:([\w-]+)\(/g
    let plain='',last=0,m
    while((m=fn.exec(s))){
      plain+=s.slice(last,m.index)+' '
      let level=1,start=fn.lastIndex,i=start
      const parts=[]
      for(;i<s.length;i++){
        if(s[i]==='(')level++
        else if(s[i]===')'&&!--level)break
        else if(level===1&&s[i]===','){parts.push(s.slice(start,i));start=i+1}
      }
      if(level)return []
      parts.push(s.slice(start,i))
      if(['is','where','has'].includes(m[1])){
        const alternatives=parts.map(part=>missing(part,possible))
        if(alternatives.every(names=>names.length))for(const names of alternatives)for(const name of names)absent.add(name)
      }
      last=i+1;fn.lastIndex=last
    }
    return classesIn(plain+s.slice(last)).filter(name=>!possible(name))
  }
  for(const name of required(clean))absent.add(name)
  return [...absent].sort()
}

export function collectDeadRules(files,css,nodes,live){
  const names=new Set(),patterns=new Set(),imports=new Set(),report=[]
  for(const f of live){
    const n=nodes.get(f)
    for(const name of n?.uses?.keys()??[])names.add(name)
    for(const name of n?.literals??[])names.add(name)
    for(const pat of n?.patterns??[])patterns.add(pat)
    for(const spec of n?.imports??[])imports.add(spec)
  }
  // These packages render their own DOM, outside the local TS/TSX import graph.
  if(imports.has('recharts'))patterns.add('recharts-*')
  if([...imports].some(s=>s.startsWith('@codemirror/')||s==='@uiw/react-codemirror'))patterns.add('cm-*')
  const globs=[...patterns].map(p=>new RegExp('^'+p.replaceAll('*','[\\w-]*')+'$'))
  const cache=new Map()
  function possible(name){
    if(!cache.has(name))cache.set(name,/^(?:is|has)-/.test(name)||names.has(name)||globs.some(re=>re.test(name)))
    return cache.get(name)
  }
  for(const [file,c] of css){
    const source=files.get(file),covered=new Uint8Array(source.length),rules=[],mixed=[]
    for(const r of c.rules){
      if(!r.selectors.length||!r.end)continue
      const deadSelectors=r.selectors.map(selector=>({selector,missing:missing(selector,possible)})).filter(arm=>arm.missing.length)
      if(!deadSelectors.length)continue
      const row={line:r.line,endLine:r.endLine,selector:r.selectors.join(', '),context:r.ctx,deadSelectors}
      if(deadSelectors.length!==r.selectors.length)mixed.push(row)
      else{rules.push(row);covered.fill(1,r.start,r.end)}
    }
    let deadLines=0,totalLines=0,marked=false,remaining=false
    for(let i=0;i<source.length;i++){
      if(source[i]!=='\n'){
        marked||=Boolean(covered[i]);remaining||=!covered[i]&&!/\s/.test(source[i])
      }
      if(source[i]==='\n'||i===source.length-1){
        totalLines++;if(marked&&!remaining)deadLines++;marked=false;remaining=false
      }
    }
    report.push({file,totalLines,deadLines,percent:totalLines?Number((100*deadLines/totalLines).toFixed(2)):0,rules,mixed})
  }
  const liveFiles=[...live].filter(f=>nodes.get(f)?.uses).sort()
  return {version:2,liveModules:liveFiles.length,liveFiles,
    basis:'Reachable runtime imports (desktop + web, eager + lazy). rules: whole rule. mixed: deadSelectors only, preserve the body and all other arms. deadLines: physical lines with no other code.',
    files:report}
}
